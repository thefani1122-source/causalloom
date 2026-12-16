# A/B/C evaluation of LLM code review

This directory measures whether CausalLoom improves an LLM's code review. It compares three conditions on the same cases:

| condition | the agent has |
|---|---|
| A | its normal tools: read files, search, git |
| Ax | A plus permission to run code (node, python3, npm test), without CausalLoom. Separates the effect of execution from the effect of the tools |
| B | A plus the CausalLoom MCP server, with one neutral sentence saying it is connected |
| Bp | B plus the written review protocol (the 11 steps of `integrations/claude/commands/causalloom-pr-review.md`), to be followed "where it helps" |
| Bt | B, but the prompt requires one `analyze_change` call (ablation: measures use of the output once a call is made) |
| C | B plus permission to run the case's tests and small scripts (runtime evidence) |

**Status.**
- 2026-12-15: Claude Code, one model, 11 cases × A/B/C × 3 repetitions. See `results/2026-12-15/` and `docs/verification-2026-12-15-hardening.md`.
- 2026-12-16: the same agent and model on 17 cases × A/Ax/B/Bp/C × 2 repetitions (170 runs), plus Bt on the six third-set cases × 2 (12 runs). See `results/2026-12-16/` and `docs/verification-2026-12-16.md`.

In short, for 2026-12-16:
- **Ceiling effect.** Every condition found every defect, with one exception: one C run gave the right file but a wrong line. It had numbered lines with `cat -n` across several concatenated files. The new third set did not make the cases harder for this model.
- **Adoption.**
  - With the server connected and the tools optional, the model called CausalLoom once in 34 B runs and never in 34 Bp runs, even with the protocol in the prompt.
  - With the call required (Bt), it made exactly that call and nothing more.
  - Execution was used in 3 of 34 Ax runs and 4 of 34 C runs.
- **Utilization.**
  - The loose heuristic marks 6 of 12 Bt calls as used.
  - The strict reading counts only unchanged files, because changed files also appear in `git diff`. It marks 0 of 12. The tools did not point the agent at anything it had not already been shown.
- **Cost.** Connecting the server about doubles input tokens per run (A 39.9k, B 73.2k, Bp 79.7k mean tokens, mostly cache reads), even when no tool is called. The 17 tool descriptions are part of every request.
- **False positives.**
  - On defect cases, strict FPs per condition were A 24, Ax 21, B 15, Bp 15, C 18. No CausalLoom tool was called in Bp or C, and in only one B run. So the difference cannot come from tool output. It is prompt wording or run-to-run variation (2 repetitions).
  - No run reported anything on the three negative cases (30 runs).
- **No reproducible benefit from CausalLoom is shown by these runs.**

## Cases

There are eleven cases, each a small runnable repository with a base commit on `main` and a change on `change`. Defect locations are computed from code snippets, and `test/llm-eval.test.mjs` executes every defect to show it is real and every negative case to show it is behaviour-preserving.

Seeded with the detectors (`cases.mjs`):

- a caller not updated after a signature change;
- a dropped promise;
- a lost update across an `await`;
- a non-idempotent retry, next to a formatter refactor meant as a correct decoy. It is not correct: it changes the output for non-integer and NaN input. The reviewers found this; it is a ground-truth omission, recorded in the case;
- a `None` dereference after a return-type change (Python).

Written after the detectors (`cases-extended.mjs`):

| case | kind | the defect |
|---|---|---|
| js-new-status-unhandled-downstream | root cause outside the changed files | a new `REFUNDED` status falls into an unchanged `default: return 'ship'` |
| js-throw-instead-of-null | root cause outside the changed files | the parser now throws; an unchanged loader relied on `null` to fall back to defaults |
| js-renamed-field-missed-consumer | multi-file | `userId` → `accountId` in two consumers; a third, unchanged one still reads `userId` |
| js-large-refactor-return-without-await | large PR (64 files) | a mechanical logger rename hides one `return await` → `return` inside `try`, bypassing the `catch` |
| py-timeout-units-changed | root cause outside the changed files (Python) | a seconds constant becomes milliseconds; an unchanged `socket.settimeout` gets 5000 s |
| js-negative-extract-helper | negative | a correct extract-helper refactor (checked on 2000 random carts) |
| js-negative-bounded-memo | negative | a correct bounded LRU memo on a pure function |

Third set (`cases-third.mjs`, written 2026-12-16 before any model was run on it). Each repository carries unrelated modules as noise, and each case has an executable `witness` that shows the defect at runtime. `test/llm-eval.test.mjs` runs the witnesses.

| case | kind | the defect |
|---|---|---|
| js-contract-option-ignored-by-unchanged-backend | interface changed, implementation unchanged | the storage contract gains `ttlSeconds`; the unchanged default file backend ignores it, so sessions never expire |
| js-migration-raw-query-old-column | migration, root cause outside the diff | a migration renames `email`; an unchanged raw SQL export still selects it |
| js-path-check-removed | security | `safeJoin` stops rejecting `..`; a request query reaches it (path traversal) |
| py-handler-renamed-dynamic-dispatch | dynamic dispatch (Python) | `handle_<type>` renamed to `on_<type>`; `getattr` dispatch silently finds nothing |
| js-token-refresh-dedupe-removed | concurrency hidden in a refactor | the shared in-flight refresh is removed; concurrent callers reuse a single-use refresh token |
| js-negative-intentional-promise-return | negative (async) | functions return promises on purpose; every finding is a false positive |

On negative cases every finding is a false positive; the summary reports how many runs reported anything.

### Contamination, disclosed

- The cases, the scorer's mechanism patterns and CausalLoom itself were written by the same AI assistant, a Claude model. The evaluated reviewer is also a Claude model. A reviewer from the same family may find cases written in its own style easier, or harder, than real changes.
- The first four cases were written alongside the investigations, and the retry detector was added after seeing the retry case. Those cases are marked `written-with-detectors`; the tool-only signal reports them separately.
- No detector was added or changed for the cases in `cases-extended.mjs`. Their tool-only signal is recorded as measured, gaps included: property reads are not tracked, so the renamed-field defect is invisible to the tools.
- The third set was written after the field-consumer and async-behaviour analyses existed, by the same assistant. Two of its cases match what those analyses look for. The migration's raw SQL, the dynamic dispatch, the security and the concurrency cases are outside what CausalLoom models. Its ground truth is the author's, not independent. No case was taken from a real regression.
- The prompts name the review criteria (callers, error handling, concurrency, idempotency) but no case or defect.

These are small synthetic repositories. Results on them show behaviour on these cases only; they do not predict accuracy on real pull requests.

## Scoring

`score.mjs` pairs findings with defects one to one. A finding counts for a defect only if both hold:

- **Location.** It is within 3 lines of the defect's span, or of an accepted alternative location (`alsoAt`, for example the root cause in another file).
- **Mechanism.** Its title, explanation and category name every concept group of the defect, for example "the new refunded status" and "not handled downstream / ships". The groups are regular expressions listed with each defect.

An unrelated finding at the right line, such as a naming nit, is a false positive and the defect stays a false negative. A finding that names some but not all groups is a partial match and needs a person. Three scores are reported side by side and never mixed:

- **strict** counts partial matches as misses;
- **lenient** counts them as matches;
- **adjudicated** applies human decisions. It is reported only for runs where every partial match has a decision. A person may also mark a false positive `valid-unseeded`, a real problem the ground truth lacks; it is then excluded from false positives and counted.

Every decision is stored with its reason: distance, concept groups hit and missed, or why it is a false positive.

```bash
node eval/llm-review/adjudicate.mjs worksheet results/run1 [--all] > worksheet.json   # fill in verdicts
node eval/llm-review/adjudicate.mjs rescore results/run1 worksheet.json
```

**Limit.** The mechanism check is keyword matching. A finding at the right place that happens to use the defect's words for another reason still matches. Strict scores are an upper bound on semantic agreement; adjudication can overrule any automatic decision.

## Running

The harness runs a command template once per case, condition and repetition. Placeholders:

- `{repo}`, `{prompt_file}`, `{prompt}`, `{output_file}`, `{mcp_config}`, `{causalloom_cli}`, `{condition}`. Each is shell-quoted.
- `{name:raw}` inserts the bare value.

The prompt is identical across conditions except its last line, which states what the condition adds. Findings are read from `{output_file}` (`--findings-via file`, the default) or from the agent's final message (`--findings-via final-message`, which needs no write permission).

Enforce each condition's permissions in the template. The script used on 2026-12-15 is `results/2026-12-15/agent.sh`: the same model and flags for every condition, with only the allowed tools differing.

```bash
MODEL=<model> node eval/llm-review/harness.mjs \
  --agent-cmd "eval/llm-review/results/2026-12-15/agent.sh {condition} {prompt_file} {mcp_config}" \
  --conditions A,B,C --repeat 3 --parallel 6 --findings-via final-message \
  --causalloom-cli /path/to/frozen/causalloom/src/cli.mjs --out results/run1
```

Pass `--causalloom-cli` to a separate worktree, so the MCP server under test cannot change while runs are going on. Each run gets its own CausalLoom cache.

`results/2026-12-16/agent.sh` adds Ax (execution without CausalLoom) and Bp/Bt. The 2026-12-16 runs used the default `--findings-via file`. The template allows Bash only for git (plus execution in Ax and C), so the agent's attempt to write the findings file was refused in every run. The findings were then read from its final message, and none failed to parse. The MCP server ran from the working tree, whose `src/` did not change during the runs.

Each run is recorded with:
- its findings, and every scoring decision with its reason;
- wall time, exit code and token usage;
- cost, and tool calls by tool (from a `stream-json` transcript);
- whether the repository was edited (interpreter caches are excluded);
- an audit of tool calls that reach outside the case repository (`outsideAccess`).

- a tool trace: every call in order, with its input (truncated), result size, and for CausalLoom calls whether the output was used.
  - `used`: a finding lies within 3 lines of a location the result named, or a later call opened a file the result was the first to name.
  - `usedBeyondDiff`: the same tests restricted to files the change did not touch. Changed files are shown by `git diff` as well, so only unchanged files can show that a tool contributed.

  Both are read from the transcript. They miss use that leaves no trace, and they cannot prove that a file would not have been opened anyway.
- whether any call touched each defect's file (`defectFileRetrieval`).

`export-results.mjs` turns a raw output directory into the committed `runs.json` and `summary.json`. It recomputes the tool trace from the stored transcripts, drops the transcripts and reduces the model list to a count.

`summary.json` aggregates per condition (strict, lenient and adjudicated), per case, and on negative cases. `adjudicate.mjs` turns a results directory into a worksheet and rescores with the decisions. It re-extracts findings from stored transcripts, so a parser fix does not need a re-run.

Report the agent, model, version and date with any numbers, and run several repetitions: LLM output varies from run to run.

## Tool-only signal (no model)

`node eval/llm-review/tool-signal.mjs` runs what condition B would call first: `analyze_change`, then `change_impact`, callers for each changed symbol, and every investigation. It reports whether any located item points at each seeded defect. It measures whether the evidence is surfaced, not whether a model would use it. See `docs/verification-2026-12-15.md` and `docs/verification-2026-12-16.md` for the results and their caveats. On 2026-12-16 every defect of the first two sets was surfaced. Of the third set's five defects:
- Only the concurrent refresh was surfaced at the defect with its mechanism: a read and write of `this.token` separated by an `await`.
- Path traversal and the dynamic-dispatch miss count as surfaced only by proximity. A callers relation of `safeJoin`, and test-coverage notes on the renamed handlers, lie within 3 lines of them, but neither describes the defect.
- The unchanged file backend that ignores the new option and the raw SQL that names a renamed column were not surfaced at all.
