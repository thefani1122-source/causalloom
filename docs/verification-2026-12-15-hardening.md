# Verification record: 2026-12-15, hardening and evaluation phase

This record covers the work after `docs/verification-2026-12-15.md`. Everything below was executed in this environment, with the numbers it produced. Nothing is estimated. Where something was not run, or a measurement needs a person, it says so.

**Correction to the earlier record.** `docs/verification-2026-12-15.md` said "No model API is reachable". That was wrong. Claude Code 2.1.347 was installed, and a child `claude -p` process could reach the model API. The LLM comparison below was run with it.

## Environment

- Intel Xeon @ 2.10 GHz, 4 cores; Linux container; Node v22.23.5.
- The earlier record reported 2.30 GHz, so this was probably a different host; timings are not directly comparable between the two records.
- Corpus: the same nest, flask and ripgrep heads as the earlier record.
- Claude Code CLI 2.1.347, with the session's configured Claude Code model. The exact model identifier is given in the accompanying report, not in the repository. The same model, CLI and flags were used for every condition and repetition.
- Language servers:
  - Pyright 1.1.414 (`pyright-langserver`);
  - rust-analyzer 1.97.0, installed during this phase with `rustup component add rust-analyzer`.

## Tests and CI

- **`npm test`:** 126 tests, 126 passed, 0 failed, 0 skipped (about 23 s). This includes:
  - the MCP subprocess tests (`test/mcp.test.mjs`): every context depth under a hard budget, and restoring review state after the server is killed with SIGKILL;
  - the Pyright and rust-analyzer fixture tests, which ran because both servers were installed.
- **`npm run eval`:** 20 legacy cases; precision 1, recall 1, F1 1. This only shows no regression.
- **GitHub Actions** (`.github/workflows/ci.yml`: install, `npm test`, `npm run eval`, `map`):
  - passed for `eded5da` with 123 tests;
  - runs for the later commits are listed in the report that accompanies this record.
  - The language servers are not installed on the CI runner, so the two cross-check tests skip there and say why.

## 1. Context packet hard limit

`fitToBudget` (`src/context/packets.mjs`) enforces the limit on `JSON.stringify(packet)`, the final serialization, including unknowns, omissions and metadata. Anything removed to fit is counted in `notListed`.

- **Unit test:** 105 combinations of depth, budget and target count, plus the budget-too-small skeleton. All are at or under budget, and `usedChars` equals the final length.
- **Over MCP:** every depth at budgets 2,000 and 3,500. The response text is at or under budget, with `usedChars` equal to its length.
- **On real repositories:** the largest unit packet at the 24,000-char budget measured 23,522 / 23,984 / 23,867 chars on nest / flask / ripgrep (HEAD~200..HEAD). Before this phase it was about 26,500.

## 2. Scoring by mechanism, with adjudication

`eval/llm-review/score.mjs` requires two things for a finding to count for a defect. It must be at one of the defect's locations, including accepted alternatives such as the root cause in another file. And it must name every concept group of the defect's mechanism.

- **Tested.** An unrelated finding on the defect line is a false positive, and the defect stays a false negative. Partial matches are scored strict and lenient, and can be decided by a person (`adjudicate.mjs`). Findings marked `valid-unseeded` are excluded from false positives.
- **Limit.** The mechanism check is keyword matching. A finding that uses the defect's words for another reason still matches, so strict true positives are an upper bound on semantic agreement.

## 3. Cases

There are 11 cases: 4 seeded with the detectors, and 7 written afterwards.

- The new ones cover three kinds:
  - 3 with the root cause outside the changed files;
  - 1 multi-file rename with a missed consumer;
  - 1 large PR of 64 files.
- Plus 2 negative cases and 1 Python case.
- Every defect is executed in `test/llm-eval.test.mjs`, and every negative case is checked for equivalence: 2,000 random carts for the extract-helper case, and 1,506 inputs including evictions for the memo case.

**Ground-truth error found by the reviewers.** The formatCents refactor in `js-retry-without-idempotency` was meant as a correct decoy. It is equivalent only for integer cents: `formatCents(150.5)` is now `"1.50.5"`, where it was `"1.50"`. Reviewers reported this in all three conditions. It is now recorded in the case and asserted in the test. The case code is unchanged, so the recorded runs stay comparable.

**Contamination.** The cases, the mechanism patterns and CausalLoom were all written by the same AI assistant, a Claude model, and the reviewer is a Claude model. No detector was changed for the new cases.

Tool-only signal, with no model (`tool-signal.mjs`):

| defects | something located within 3 lines | at the primary location |
| --- | --- | --- |
| written with the detectors | 5 of 5 | 5 of 5 |
| written afterwards | 4 of 5 | 2 of 5 |

For the cases written afterwards:
- The renamed field is invisible to the tools, because property reads are not tracked.
- No tool item names the dropped `await`.

## 4. Evidence kinds

Every investigation item now carries a kind: observation, relation, pattern or risk. Concurrency and retry investigations emit the observed syntax, for example "read of X on line r is separated from its write on line w by an await on line a". The inferred risk ("possible lost update", "possible duplicate side effect") is a separate item, with `assumes` and `wouldRefute`. Tests assert that no risk is labelled as observed, and that observation text contains no risk words.

## 5. Review state across restarts

Hypotheses and coverage are persisted per change set. A change set is keyed by its effective base commit and head commit, or `WORKTREE`, and records the head snapshot id.

State whose snapshot no longer matches is not applied. It is set aside as `*.stale-<snapshot>.json`, and the restore reports why.

Tested:
- 5 unit tests: committed restore, a stale working tree, snapshot-scoped hypotheses, an unreadable file, and memory-only mode;
- one MCP test: the server is killed with SIGKILL and a new one restores; a different change set restores nothing.

## 6. LLM review: conditions A, B and C, run with Claude Code

- **Setup:**
  - 11 cases × 3 conditions × 3 repetitions = 99 runs, 6 at a time, plus a 3-run pilot.
  - CausalLoom for B and C was frozen at commit `43c7646` in a separate worktree; each run had its own cache.
  - Identical flags in every condition: `--output-format stream-json --no-session-persistence --strict-mcp-config --setting-sources "" --disable-slash-commands --permission-mode dontAsk --tools Read,Grep,Glob,Bash --max-budget-usd 4`.
  - Allowed Bash:
    - A: `git diff/log/show/status`;
    - B: A plus the CausalLoom MCP tools;
    - C: B plus `node`, `python3` and `npm test`.
- **Prompt:** identical except for its last line, which states what the condition adds (`promptFor` in `harness.mjs`). The script is `eval/llm-review/results/2026-12-15/agent.sh`. Every run's findings, decisions, usage, cost, tool calls and audit are in `eval/llm-review/results/2026-12-15/abc/runs.json`.

Results, strict scoring, all 33 runs per condition:

| condition | TP | FP | FN | precision | recall | mean tokens | mean wall (s) | cost (USD, 33 runs) | runs that called CausalLoom | runs that executed code |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 30 | 26 | 0 | 0.536 | 1.000 | 28,180 | 9.9 | 1.53 | – | 0 |
| B | 30 | 19 | 0 | 0.612 | 1.000 | 46,542 | 10.2 | 1.68 | **0 of 33** | 0 |
| C | 30 | 27 | 0 | 0.526 | 1.000 | 52,551 | 11.6 | 1.87 | **0 of 33** | 24 |

- Lenient scores are identical: no partial matches occurred.
- On the two negative cases, 0 findings were reported in all 18 runs.
- No run modified a repository file. The Python runs in C created `__pycache__`, which is not counted.
- No run read outside its case repository, except C runs writing scratch scripts to `/tmp`, as the prompt allowed. The transcripts were audited automatically (`outsideAccess`), and every flagged call was read.

Harness faults found and fixed during this run:
- **Findings parser.** 3 runs, all on `js-throw-instead-of-null`, were first reported as parse failures. The cause was an unbalanced `{` inside a JSON string. Rescoring from the stored transcripts recovered them; the table above includes them.
- **Repository edits.** `__pycache__` was first counted as a repository edit.

### Ablation Bt: B with tool use required (reported separately)

Bt is condition B with one added sentence: "Call analyze_change before concluding, and use the other CausalLoom tools where they help." Because the prompt differs, Bt is not part of the A/B/C comparison.

| condition | TP | FP | FN | precision | recall | mean tokens | mean wall (s) | cost (USD, 33 runs) | CausalLoom calls |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Bt | 30 | 25 | 0 | 0.545 | 1.000 | 53,304 | 12.2 | 2.16 | `analyze_change` 33, `change_impact` 1, nothing else |

### What the runs show, and what they do not

- **Ceiling effect.** Recall was 100% in every condition and every repetition. These cases are too easy for this model to show whether CausalLoom helps find defects. Harder cases are needed: larger repositories, subtler cross-file effects, and defects that are not visible in the diff.
- **Unprompted, the model did not use CausalLoom at all** (0 of 66 runs in B and C). It read the diff with git and a few files, then answered. So B and C measure the cost of having the tools connected, not their benefit: 65% to 86% more tokens than A.
- **When required, it made the one required call and almost nothing else.** No investigation or context packet was ever requested. The findings matched A's.
- **Precision differences are not established.** B's precision of 0.612 against A's 0.536 comes from runs that never called CausalLoom. With 33 runs each, the difference is within run-to-run variation; it is not evidence of an effect.
- **Strict precision understates reviewer quality.** Of the 59 distinct false positives in A/B/C, many describe real behaviour changes that the ground truth omits. On reading them (an assistant's reading, not a human adjudication):
  - `describe()` now reports inactive users as "unknown";
  - `renew()` throws for plans without a currency;
  - `deposit()` now returns a Promise;
  - `refund()` accepts negative amounts;
  - `pay(..., 0)` throws `undefined`;
  - the formatCents change verified above.
- **Pending human adjudication.** Worksheets listing every false positive are in `results/2026-12-15/*/worksheet.json`. No adjudicated score is reported, because no person has adjudicated.

## 7. Pyright and rust-analyzer

The measurement and the plan are in `docs/semantic-integration-plan.md`. In short, on sampled call sites:

- **Disagreements:** 0. Both cases agree: 390 on flask (Pyright 1.1.414) and 470 on ripgrep (rust-analyzer 1.97.0).
- **Gains:** the server resolves 215 and 539 project calls, respectively, that CausalLoom leaves unresolved.
- **CausalLoom wrong:** 5 trait-dispatch calls in ripgrep that CausalLoom labels external.

Nothing from either server is used in CausalLoom's output.

## 8. Benchmarks (`bench/run.mjs --only perf`, this phase)

| repository | files | cold index (ms) | unchanged refresh (ms) | new engine, disk cache (ms) | peak RSS (MB) |
| --- | --- | --- | --- | --- | --- |
| nest | 2380 | 11,174 | 192 | 2,209 | 1,261 |
| flask | 83 | 527 | 39 | 107 | 200 |
| ripgrep | 105 | 1,071 | 39 | 202 | 287 |

- **Resolution counts** are identical to the earlier record (for example, nest: 36,494 calls resolved), so indexing behaviour did not change.
- **Timings** are 10–25% slower than the earlier record, probably because of the different host noted above.
- **Incremental refresh on nest:**
  - a comment in the most-imported file took 1,073 ms and re-extracted 1 file;
  - a new export there took 6,748 ms and re-extracted 1,780 files.

## Unverified

- Whether CausalLoom improves review on harder, realistic changes: not measured, and these cases cannot show it.
- Human adjudication of the 59 + 25 false positives.
- Other models or agents (only one Claude Code model was run).
- The semantic cross-check on repositories other than flask and ripgrep. Pyright was measured without flask's dependencies installed.
