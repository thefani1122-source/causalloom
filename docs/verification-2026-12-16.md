# Verification, 2026-12-16

What was executed for this round of work, with numbers. Everything below was run in this environment, on 2026-12-16:

- Linux; Intel Xeon @ 2.30 GHz × 4.
- Node v22.23.5.
- Pyright 1.1.414.
- rust-analyzer 1.97.0, plus toolchains 1.89.0 and 1.90.0 for the lockfile bisection.

The work started at `6bd9711`. Where a number comes from a test rather than a measurement, it says so.

## Tests

| run | tests | pass | fail | skipped |
|---|---|---|---|---|
| `npm test` with `CAUSALLOOM_REQUIRE_SEMANTIC_SERVERS=1` and `CAUSALLOOM_TEST_OLD_RUST_ANALYZER_BIN` set: real Pyright, rust-analyzer 1.97 and 1.89 must be present | 154 | 154 | 0 | 0 |
| `npm run eval`: deterministic source-to-effect corpus, 20 synthetic cases | 20 | 20 (P = R = F1 = 1.0) | 0 | – |
| CI `semantic-servers` job, run [49719890652](https://github.com/thefani1122-source/causalloom/actions/runs/49719890652) at `603bad4` (Pyright 1.1.414, rust-analyzer 1.97.0 and 1.89.0, Python 3.12) | 8 | 8 | 0 | 0 |

- The default CI `test` job does not install the servers. There, the tests that need them are skipped and say why; those skips are not counted as coverage.
- The `semantic-servers` job exists to run them. It is `continue-on-error`, so it reports and never gates.
- The CI result for the final commit is recorded in the final report, not here: a later commit to this file would itself be untested.

MCP subprocess tests (`test/mcp.test.mjs`, `test/operational.test.mjs`) are part of `npm test`. They spawn the server as a child process, speak JSON-RPC over stdio, and include a restart of the server on the same change set.

## Required scenarios and where they are tested

| # | scenario | test | status |
|---|---|---|---|
| 1 | rename with an unchanged third consumer | `fields.test.mjs` "renamed interface field: unchanged typed consumer…" | passes |
| 2 | unrelated types sharing a property name | `fields.test.mjs` "property references resolve per declaration: user.userId and payment.userId stay distinct" | passes |
| 3 | destructuring and computed properties | `fields.test.mjs` (destructuring in test 2; computed access in "removed field with computed access…") | passes |
| 4 | the 64-file dropped `return await` | `async-diff.test.mjs` "the 64-file refactor: only the dropped return-await in try is reported" | passes |
| 5 | an intentional Promise return is not a false positive | `async-diff.test.mjs` "async behaviour changes: … intentional promise return …"; LLM case `js-negative-intentional-promise-return` | passes; 0 findings in 12 LLM runs |
| 6 | changed interface, unchanged implementation | `fields.test.mjs` test 2 (unchanged implementation), `intel.test.mjs` "impact of a changed interface or class includes its subtypes" | passes |
| 7 | Pyright inferred call | `semantic-service.test.mjs` "Pyright: an inferred-type call the syntactic resolver leaves unresolved is a gain with provenance" (real Pyright) | passes, 0 skipped with the server required |
| 8 | Rust trait dispatch | `semantic-service.test.mjs` "rust-analyzer: trait method dispatch on a concrete type, with build scripts and proc macros off" (real rust-analyzer) | passes, 0 skipped with the server required |
| 9 | LSP timeout and unavailability | `semantic-service.test.mjs` "timeouts and an absent server leave the review usable…", "a crashed server is restarted once…" (fake LSP) | passes |
| 10 | conflicting semantic and heuristic resolutions | `semantic-service.test.mjs` "semantic second opinion: conflict shown with both targets…" (fake LSP; no real conflict occurred on flask or ripgrep) | passes |
| 11 | a large multi-package PR | `scenarios.test.mjs` "a large multi-package change is decomposed, bounded, and points at the package left behind" (4 packages, 125 files; 81 changed; a field rename is left behind in one package of 40 files) | passes |
| 12 | packet budget | `intel.test.mjs` "the final serialized packet never exceeds budgetChars, at every depth and budget" | passes |
| 13 | review-state restart without crossing snapshots | `review-state.test.mjs` (5 tests, including "state of another head snapshot is moved aside, never merged"), `mcp.test.mjs` "review state survives a server process restart" | passes |
| 14 | concurrent indexing, bounded and recoverable | `operational.test.mjs` "concurrent indexing of several repositories and by several processes shares one cache safely", "a cancelled indexing run leaves the engine usable" | passes |
| 15 | the Claude Code workflow uses relevant context tools | `scenarios.test.mjs` checks that the documented workflows name only existing tools. Whether a model *follows* them was measured in the LLM evaluation below. | the documentation test passes; **in practice the model did not use the tools** (see below) |
| 16 | the reviewer can reject a hypothesis, with no gate | `scenarios.test.mjs` "the reviewer can reject a hypothesis; coverage and state never act as a gate" | passes |

## Property and field references (TypeScript/JavaScript)

- Property accesses, writes, destructuring and computed keys are resolved through the checker to the declaring type member.
- A renamed, removed, retyped or newly optional field is reported with its references in unchanged files.
- Name-only matches are labelled heuristic and kept separate from checker-resolved ones.

On nest (2,380 files) the index holds:

| item | count |
|---|---|
| property declarations | 10,044 |
| references, total | 37,063 |
| resolved | 21,293 |
| ambiguous | 314 |
| external | 1,731 |
| unresolved, receiver untyped | 11,504 |
| unresolved, property not on the receiver's type | 2,044 |
| unresolved, computed key | 177 |

The 11,504 untyped receivers are mostly values typed `any` because declaration files from `node_modules` are not loaded. That limit was already recorded.

**Cost, measured on nest with the same machine and command at `6bd9711` and at the head of this work:**

| | before (6bd9711) | after |
|---|---|---|
| cold index | 10.4 s | 12.8–13.2 s (two runs) |
| peak RSS | 1,267 MB | 1,764–1,926 MB |
| refresh after a new export in the most-imported file | 7.0 s | 8.5–8.6 s |
| unchanged refresh | 164 ms | 168–185 ms |

The stored data is small. The cost is the checker work: resolving every property access forces types to be computed and cached. Property tracking is TypeScript-only. flask is within noise of 2026-12-15 (cold 415 → 454 ms). Resolving property references lazily, only for the fields a change touches, is listed in the roadmap.

No measurement on real repository history shows that field-consumer reports catch real regressions. The evidence is the tests above and the synthetic cases.

## Async behaviour changes

`src/change/async-diff.mjs` compares base and head. It reports:
- an `await` removed so the promise floats, or so the value is now a promise;
- `return await` removed inside `try`;
- an `await` that left a `try`;
- an `await` replaced by a `.then` chain;
- awaited loops turned into async `forEach`/`map` callbacks;
- functions that became, or stopped being, async, with how unchanged callers consume the result.

The 64-file refactor test reports exactly one item: the dropped `return await` in `try`, out of 64 changed files. The intentional-Promise-return test reports nothing. On real repositories, the async analysis has only been exercised through the `HEAD~N` change sets in the benchmarks; there it ran without error. Its findings there were not adjudicated.

## Pyright and rust-analyzer

See `semantic-integration-plan.md` for what is implemented. Measured:

- **Change-scoped second opinion.**
  - flask `HEAD~30..HEAD`, 40 targets: agree 58, conflict 0, gain 16, server-external 87.
  - ripgrep: agree 21, conflict 0, gain 31, server-external 72.
  - `git status` was clean after both runs. The second ripgrep run hit the cache and took 23 ms; the cache file is mode 0600.
- **Whole-sample cross-check, re-run with unchanged numbers.**
  - flask: agree 390, disagree 0, gain 215 (1,981 call sites checked).
  - ripgrep: agree 470, disagree 0, gain 539, CausalLoom-only 1, CausalLoom-external-but-server-project 5 (2,579 checked).
- **Lockfile bisection.** CI run 49718694483 failed at `9b41979`: rust-analyzer 1.89.0 created `Cargo.lock` in the test repository, which breaks the read-only rule. Reproduced locally:

  | rust-analyzer | creates `Cargo.lock` |
  |---|---|
  | 1.89.0 (2025-08-04) | yes |
  | 1.90.0 (2025-09-14) | no |
  | 1.91.0 | no |
  | 1.93.0 | no |
  | 1.97.0 | no |

  Fixed in `603bad4` with a version gate and before/after detection. With the gate bypassed, 1.89 is detected and reported (`Cargo.lock created`). CI run 49719890652 passed with both versions.

## Operational

These are all covered by tests (see the scenario table):
- Review state merges concurrent writers under a lock: 4 processes × 15 hypotheses, 60 kept.
- A dead lock or a truncated file is recovered.
- State from another snapshot is moved aside.
- Directories are 0700 and files 0600.
- Temporary files older than one hour and stale state older than 30 days are pruned; a write in progress is never removed.
- A full review through every tool, every concern and the CLI leaves the repository's files, mtimes, status, refs, branch, worktrees, stash and config unchanged.

**Memory with three repositories in one process** (flask, ripgrep and nest indexed concurrently): cold 11.4 s; RSS 826 MB after indexing and 898 MB after three `HEAD~50` change sets.

## Benchmarks

`node bench/run.mjs --only perf`, on a temporary clone of each repository with an empty cache.

| repository | files | cold (ms) | unchanged (ms) | disk cache, new engine (ms) | peak RSS (MB) |
|---|---|---|---|---|---|
| flask `49943b5a` | 83 | 454 | 57 | 97 | 225 |
| nest `f9d9231` | 2,380 | 13,150 | 185 | 1,972 | 1,926 |
| ripgrep `3e85c6c` | 105 | 1,018 | 41 | 176 | 307 |

| repository | range | files | changed symbols | units | change set (ms) | impact (ms) | `analyze_change` chars |
|---|---|---|---|---|---|---|---|
| flask | HEAD~200..HEAD | 156 | 829 | 12 | 360 | 27 | 12,985 |
| nest | HEAD~200..HEAD | 288 | 964 | 82 | 1,245 | 296 | 63,862 |
| ripgrep | HEAD~200..HEAD | 90 | 608 | 21 | 597 | 41 | 16,585 |

Unit context packets stayed under 24,000 characters in every range, because the budget holds.

## LLM evaluation

Claude Code, one model (not named in the repository), 2026-12-16. Results are in `eval/llm-review/results/2026-12-16/`; the method is in `eval/llm-review/README.md`.

**Runs.** 17 cases × 5 conditions × 2 repetitions = 170 runs:
- A: baseline.
- Ax: baseline plus execution.
- B: CausalLoom connected.
- Bp: B plus the written 11-step protocol.
- C: B plus execution.

Plus 12 runs of Bt (an `analyze_change` call required) on the six new cases.

| condition | runs | strict TP / FP / FN | precision | recall | mean tokens | cost (USD) | runs calling CausalLoom | CausalLoom calls |
|---|---|---|---|---|---|---|---|---|
| A | 34 | 30 / 24 / 0 | 0.56 | 1.00 | 39,893 | 2.35 | – | – |
| Ax | 34 | 30 / 21 / 0 | 0.59 | 1.00 | 37,786 | 2.34 | – | – |
| B | 34 | 30 / 15 / 0 | 0.67 | 1.00 | 73,241 | 2.62 | 1 | 1 |
| Bp | 34 | 30 / 15 / 0 | 0.67 | 1.00 | 79,668 | 3.19 | 0 | 0 |
| C | 34 | 29 / 18 / 1 | 0.62 | 0.97 | 73,919 | 2.78 | 0 | 0 |
| Bt (third set only) | 12 | 10 / 1 / 0 | 0.91 | 1.00 | 68,629 | 0.94 | 12 | 12 |

What this shows:

- **No benefit from CausalLoom is demonstrated.**
  - Recall is at the ceiling in every condition. The one miss, in C, was a mislocalized line: the agent numbered several concatenated files with `cat -n`.
  - The new, harder-by-design third set did not change that for this model.
- **The model does not adopt the tools when they are optional.**
  - B: 1 call in 34 runs.
  - Bp: 0 calls in 34 runs, although the protocol was in the prompt and the server was connected with all 17 tools listed. This was checked in the transcripts.
  - Execution was rarely used either: 3 of 34 Ax runs, 4 of 34 C runs.
- **When a call is required (Bt), the output is not used beyond the diff.**
  - The model makes the one required `analyze_change` call and nothing more.
  - The loose utilization heuristic marks 6 of 12 calls as used.
  - Restricted to files outside the diff, 0 of 12 count. The tool did not point the agent at anything `git diff` had not shown it.
- **False positives.**
  - B and Bp had fewer strict FPs than A (15 vs 24), but B made one CausalLoom call and Bp none. The difference cannot come from tool output: it reflects prompt wording or run-to-run variation, with only 2 repetitions.
  - No run reported anything on the three negative cases (30 runs).
- **Cost of connecting the server.** Mean tokens per run roughly double (A 39.9k → B 73.2k), mostly cache reads, even with no tool call. The 17 tool descriptions travel with every request.

**Not done:**
- No human adjudication. The strict FPs include real behaviour changes that the ground truth omits, as found on 2026-12-15.
- No unresolved-rate metric per finding.
- No second model or agent.
- No case taken from a real regression.

**Contamination:** the cases, the ground truth, the scorer and CausalLoom were written by the same assistant family as the reviewer. The third set was written after the field and async analyses existed.

### Tool-only signal (no model)

`eval/llm-review/tool-signal.mjs` reports whether any tool output points within 3 lines of each defect. Of 15 defects, 13 are "surfaced". That count overstates what the tools provide.

| case | defect | surfaced | at primary location | by |
|---|---|---|---|---|
| js-renamed-field-missed-consumer | analytics-reads-old-field | yes | yes | field-consumers (*new*; invisible on 2026-12-15) |
| js-large-refactor-return-without-await | invoice-catch-bypassed | yes | yes | async-behaviour (`return-await-removed-in-try`) |
| js-token-refresh-dedupe-removed | concurrent-refresh-reuses-token | yes | yes | concurrency (read/write of `this.token` across an `await`) |
| js-path-check-removed | path-traversal | proximity only | no | callers of `safeJoin`; nothing about the missing check |
| py-handler-renamed-dynamic-dispatch | dispatch-finds-no-handler | proximity only | no | test-coverage notes on the renamed handlers; `getattr` dispatch stays unresolved, as designed |
| js-new-status-unhandled-downstream, py-timeout-units-changed | (2) | proximity only | no | test-coverage notes |
| js-contract-option-ignored-by-unchanged-backend | file-backend-ignores-ttl | **no** | – | – |
| js-migration-raw-query-old-column | export-selects-renamed-column | **no** | – | – |

The other six defects of the first two sets are surfaced at their location, by callers and investigations. The field and async analyses were written with knowledge of the two cases they now surface, so those two results are not independent evidence.

## Limitations stated plainly

- CausalLoom provides evidence. It finds no bugs by itself, and an empty result says nothing about correctness.
- Python and Rust stay syntactic. The semantic servers add a second, labelled answer for changed code only, when enabled.
- The LLM evaluation is synthetic, small, contaminated, run with one model, and not adjudicated. It shows no benefit, and it shows that the tools are not adopted unprompted.
- Property tracking costs about 25% cold-index time and 40–50% peak memory on a large TypeScript monorepo.
- Manual tests not done:
  - Pyright with a fully populated virtualenv on a real project;
  - rust-analyzer on a workspace that needs build scripts (they are off by design);
  - Windows and macOS.
