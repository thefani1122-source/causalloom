# Verification record: 2026-12-15 (v0.5.0)

This record lists what was actually executed for the v0.5 code intelligence engine, with the
numbers it produced. Nothing here is estimated. Where something was not run, it says so.

## Environment

- Intel Xeon @ 2.30 GHz, 4 cores; Linux container; Node v22.23.5.
- Corpus (local clones, read-only use):

| repository | language | head | head date |
| --- | --- | --- | --- |
| nestjs/nest | TypeScript monorepo | `f9d9231cc59d` | 2026-12-15 |
| pallets/flask | Python | `49943b5a9441` | 2026-10-30 |
| BurntSushi/ripgrep | Rust workspace | `3e85c6c148fd` | 2026-11-24 |

Every benchmark repository ran in its own process. Each used a temporary `git clone --local`
and an empty cache directory (`bench/run.mjs`).

## Tests

`npm test`: **110 tests, 110 passed, 0 failed** (node:test, about 9 s).

| file | what it covers |
| --- | --- |
| `test/engine.test.mjs` | the v0.4 source-to-effect engine, legacy MCP and CLI (unchanged behaviour) |
| `test/intel.test.mjs` | snapshots, adapters (TS semantic; Python and Rust syntactic), stable ids, incremental reuse, fingerprints, impact, context packets and their bounds, investigations |
| `test/change.test.mjs` | change sets from real git history, merge-base, moves, dependency changes, impact, stale and bounded change sets, Python on both sides of a diff |
| `test/mcp.test.mjs` | the stdio MCP server as a subprocess: engine tool workflow, validation and path traversal, cancellation of a queued request |
| `test/cli.test.mjs` | engine CLI commands |
| `test/llm-eval.test.mjs` | seeded review cases (defects reproduced at runtime, decoy refactor shown correct), scoring, usage extraction, the harness with a stub agent, tool signal |
| others | review intent, project config, review CLI, legacy evaluation corpus |

`npm run eval` (the v0.4 labelled corpus): 20 cases, precision 1, recall 1, F1 1.
That corpus was written with the engine and only shows no regression.

## Indexing (`npm run bench`, perf)

| repository | files indexed | symbols | calls | cold (ms) | unchanged refresh (ms) | new process, disk cache (ms) | peak RSS (MB) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| nest | 2380 | 17026 | 123394 | 9546 | 198 | 1810 | 1262 |
| flask | 83 | 1956 | 3961 | 415 | 28 | 77 | 201 |
| ripgrep | 105 | 4156 | 18047 | 950 | 45 | 221 | 285 |

### Incremental refresh

| repository | edit | file | importers | ms | files re-extracted |
| --- | --- | --- | --- | --- | --- |
| nest | comment in leaf file | `gulpfile.mjs` | 0 | 943 | 1 |
| nest | comment in most-imported file | `packages/common/index.ts` | 1241 | 956 | 1 |
| nest | new export in most-imported file | `packages/common/index.ts` | 1241 | 5798 | 1780 |
| flask | comment / new export in most-imported file | `src/flask/__init__.py` | 89 | 35–36 | 1 |
| ripgrep | comment / new export in most-imported file | `crates/core/flags/lowargs.rs` | 56 | 72–83 | 1 |

Before the token-stream fingerprint (commit `fe7918c`), the nest comment edit in
`packages/common/index.ts` took 6216 ms and re-extracted 1780 files. A change that alters tokens
(a new export, a body edit) still re-extracts every TypeScript file that depends on it. Type facts
can change through imports, so this is the conservative choice. Python and Rust facts are per-file
syntax, so only the edited file is re-extracted.

About 0.9 s of every nest refresh is rebuilding the TypeScript program, even when the old program
is reused.

### Call and import resolution (whole index, tests included)

| repository | calls resolved | ambiguous | external | unresolved | imports resolved | external | unresolved |
| --- | --- | --- | --- | --- | --- | --- | --- |
| nest | 36494 | 444 | 16751 | 69705 | 6928 | 1698 | 39 |
| flask | 803 | – | 1058 | 2100 | 316 | 332 | – |
| ripgrep | 3769 | 21 | 5223 | 9034 | 626 | 453 | 1 |

nest is broken down by file role:

| role | resolved | external | ambiguous | unresolved |
| --- | --- | --- | --- | --- |
| source | 7035 | 4380 | 70 | 3478 |
| tests | 29456 | 12371 | 374 | 66136 |

Unresolved calls in nest source, by reason:
- 2747: the checker found no declaration. Mostly types from `node_modules` packages that the
  index does not load (`reflect-metadata`, `rxjs`), for example `Reflect.getMetadata` and
  `isObservable`.
- 720: calls through values (callbacks, `next`, `handler`).
- 11: undeclared globals.

In tests, the unresolved calls are dominated by test-framework globals and chained assertion
APIs. These calls are reported as unresolved, not guessed. Python and Rust resolution is
binding-based: a method call on a value whose type is not known stays unresolved.

## Change analysis over real revision ranges

All times are in ms; sizes are the characters of the JSON tool response. The unit packet is
`get_context` for the review unit with the most changed symbols, at depth `impact` and the default
budget (24,000 characters).

| repository | range | files | lines | changed symbols | units | change set | impact | impacted | tests reached | analyze_change | change_impact | unit packet |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| nest | HEAD~1 | 3 | 4 | 0 | 1 | 1475 | 1 | 0 | 0 | 1657 | 163 | 825 |
| nest | HEAD~10 | 24 | 353 | 21 | 8 | 252 | 5 | 35 | 12 | 8560 | 23063 | 24340 |
| nest | HEAD~50 | 110 | 3738 | 304 | 27 | 643 | 92 | 851 | 405 | 21799 | 62437 | 26743 |
| nest | HEAD~200 | 288 | 15154 | 964 | 82 | 1286 | 317 | 2231 | 634 | 61509 | 72699 | 26521 |
| flask | HEAD~10 | 18 | 693 | 37 | 6 | 141 | 1 | 47 | 11 | 3640 | 26010 | 26143 |
| flask | HEAD~200 | 156 | 12896 | 829 | 12 | 342 | 27 | 473 | 37 | 10345 | 55696 | 26142 |
| ripgrep | HEAD~10 | 22 | 441 | 7 | 9 | 241 | 1 | 23 | 0 | 7868 | 11326 | 18861 |
| ripgrep | HEAD~200 | 90 | 9582 | 608 | 21 | 567 | 36 | 499 | 2 | 15764 | 46410 | 26258 |

The first change set on nest (HEAD~1, about 1.3–1.5 s) includes indexing the head revision.

These runs found three bounding defects, all fixed in commit `3091b1c`:
1. For nest HEAD~200, `get_context` returned `response-too-large` (186,351 characters). The
   lists of omitted items and unknowns were not counted against the budget.
2. Unit packets on flask and ripgrep were 30–146 k characters with a 24 k budget, for the same
   reason.
3. `change_impact` listed all 392 targets (86 k characters). It now lists the 60 with the widest
   reach and reports the total.

## Memory

- One nest index peaks at about 1.26 GB RSS.
- Before `4d3c550`, an engine kept up to five revision indexes and every change set. The nest
  retrieval run (40 revisions) peaked at **5,678 MB**. It now keeps 2 revision indexes by
  default (`maxRevisionIndexes`, 1 in the retrieval benchmark) and 8 change sets. With the default
  V8 heap, the same run peaked at 4,307 MB, with identical results. With
  `--max-old-space-size=2048` it peaked at **1,021 MB**, also with identical results. The 4.3 GB
  was the heap growing before collection, not retained indexes.
- The legacy whole-repository source-to-effect analysis on nest took 688.7 s and about 1 GB and
  produced 53 findings. The engine runs it only on a neighbourhood of the target symbols: the
  target files, callers up to 3 levels and their direct imports, at most 160 files. That takes
  about 4 s on nest.

## Retrieval: co-changed files from real commits

**Question:** given the most-changed source file of a real commit, does ranking files by
CausalLoom relations retrieve the other files that the commit changed, better than grep or path
proximity?

**Setup:**
- Each commit is evaluated on its parent snapshot.
- We used the 40 most recent eligible commits per repository.
- The CausalLoom weights were fixed before the first run and were not tuned.
- Co-change is only a proxy for "context a reviewer needs".

The table uses code files only as ground truth (supported languages, source or test).

| repository | method | recall@5 | recall@10 | precision@10 | MRR | recall (whole list) | median list length |
| --- | --- | --- | --- | --- | --- | --- | --- |
| nest | causalloom | **0.651** | **0.695** | **0.098** | 0.640 | 0.766 | 19.5 |
| nest | grep | 0.461 | 0.507 | 0.073 | 0.457 | 0.682 | 17 |
| nest | path | 0.616 | 0.647 | 0.095 | **0.675** | 0.744 | 112.5 |
| nest | causalloom+grep | 0.651 | 0.695 | 0.098 | 0.642 | **0.841** | 46 |
| flask | causalloom | 0.157 | 0.237 | 0.053 | 0.204 | 0.282 | 6 |
| flask | grep | 0.269 | 0.325 | 0.063 | **0.328** | 0.533 | 6 |
| flask | path | **0.281** | **0.352** | 0.065 | 0.185 | **0.684** | 35.5 |
| flask | causalloom+grep | 0.176 | 0.308 | **0.068** | 0.232 | 0.580 | 13 |
| ripgrep | causalloom | 0.337 | 0.419 | 0.080 | 0.308 | 0.424 | 8 |
| ripgrep | grep | 0.188 | 0.351 | 0.068 | 0.291 | 0.461 | 18.5 |
| ripgrep | path | **0.349** | **0.449** | **0.095** | 0.254 | 0.449 | 14.5 |
| ripgrep | causalloom+grep | 0.340 | 0.448 | 0.090 | **0.326** | **0.562** | 21 |

Skipped commits:
- nest: 4 without a supported-language seed, 11 with no other existing file changed.
- flask: 2 too large, 47 without a seed, 240 with no truth, 36 with only non-code co-changes.
- ripgrep: 53 without a seed, 129 with no truth, 5 with only non-code co-changes.

**Reading:**
- On the TypeScript monorepo, where resolution is compiler-backed, CausalLoom relations ranked
  co-changed files clearly better than grep and slightly better than path proximity. Path still
  had the best MRR.
- On flask (Python, syntactic), CausalLoom was **worse** than both baselines.
- On ripgrep (Rust, syntactic), it was about equal to path proximity.
- Adding grep to CausalLoom raised whole-list recall everywhere, at the cost of longer lists.
- This is **not** evidence that CausalLoom improves review. It measures one retrieval proxy.

## Tool signal on seeded review cases

`eval/llm-review/cases.mjs` holds 4 small repositories with 5 seeded defects. A test runs each
defect and shows that it reproduces; the decoy refactor is shown to be correct.

`node eval/llm-review/tool-signal.mjs` runs what an agent in condition B would call first:
`analyze_change`, `change_impact`, callers of each changed symbol, and every investigation.
Located items from these calls pointed within 3 lines of **5 of 5** defects.

| defect | surfaced by | located items in the case |
| --- | --- | --- |
| caller not updated for a new parameter | api-compatibility ("passes 1 argument; charge now takes 2"), callers | 9 |
| floating promise | error-handling ("caller does not await or return the promise") | 8 (both defects) |
| lost update across `await` | concurrency (read, await, write of `this.balance`) | (same case) |
| retry around a non-idempotent charge | idempotency (call inside a try block within a loop reaches a network call) | 7 |
| Python `None` dereferenced | callers only ("calls find_user") | 4 |

Caveats, all material:
- The cases and the detectors were written by the same author.
- The retry detector was written **after** seeing the retry case.
- Most located items do not point at a defect; this measures whether evidence is surfaced, not
  whether a model would find the defect in it.
- The Python case is surfaced only as a caller relation; there is no `None` or type analysis for
  Python.

## LLM review comparison (conditions A, B and C): NOT EXECUTED in this record

> **Correction (later the same day).** The statement below that no model API is reachable was wrong: Claude Code was installed and a child `claude -p` could reach the API. The comparison was run afterwards; see `docs/verification-2026-12-15-hardening.md`.

`eval/llm-review/harness.mjs` runs any agent CLI on each case under three conditions:
- A: normal tools;
- B: plus CausalLoom MCP;
- C: plus runtime reproduction.

It scores findings (true positives, false positives, false negatives, localization) and records
tokens when the agent reports them. It was tested only with a stub agent.

No model API is reachable from the environment where this work was done, so no real model has
been evaluated. **There is no measured evidence yet that CausalLoom improves LLM review.**
`eval/llm-review/README.md` gives the commands to run it with Claude Code or Codex.

## Earlier measurements (same session, before the final commits)

MCP over stdio on nest: `repository_overview` 2.0 s (first index from cache), `analyze_change`
1.8–3 s, other engine tools 130–170 ms.
