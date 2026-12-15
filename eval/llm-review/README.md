# A/B/C evaluation of LLM code review

This directory measures whether CausalLoom improves an LLM's code review. It compares three conditions on the same cases:

| condition | the agent has |
|---|---|
| A | its normal tools: read files, search, git |
| B | A plus the CausalLoom MCP server |
| C | B plus permission to run the case's tests and small scripts (runtime evidence) |

**Status.** The harness, cases and scorer are implemented and tested (`test/llm-eval.test.mjs`): each seeded defect is executed to prove it is real, and the pipeline runs end to end with a stub agent. **No real model has been evaluated yet.** The environment where this was built had no access to a model API. There are no results to report until someone runs it.

## Cases

There are eleven cases, each a small runnable repository with a base commit on `main` and a change on `change`. Defect locations are computed from code snippets, and `test/llm-eval.test.mjs` executes every defect to show it is real and every negative case to show it is behaviour-preserving.

Seeded with the detectors (`cases.mjs`):

- a caller not updated after a signature change;
- a dropped promise;
- a lost update across an `await`;
- a non-idempotent retry, next to a correct decoy refactor;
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

On negative cases every finding is a false positive; the summary reports how many runs reported anything.

### Contamination, disclosed

- The cases, the scorer's mechanism patterns and CausalLoom itself were written by the same AI assistant, a Claude model. The evaluated reviewer is also a Claude model. A reviewer from the same family may find cases written in its own style easier, or harder, than real changes.
- The first four cases were written alongside the investigations, and the retry detector was added after seeing the retry case. Those cases are marked `written-with-detectors`; the tool-only signal reports them separately.
- No detector was added or changed for the cases in `cases-extended.mjs`. Their tool-only signal is recorded as measured, gaps included: property reads are not tracked, so the renamed-field defect is invisible to the tools.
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

The template must make the agent write `{"findings":[{file,line,severity,title,explanation}]}` to `{output_file}`; the prompt asks for exactly that. Enforce each condition's permissions in the template, typically by running the harness once per condition:

```bash
# Claude Code (check flags against `claude --help` for your version)
node eval/llm-review/harness.mjs --conditions A --repeat 3 --out results/claude-A \
  --agent-cmd 'claude -p "$(cat {prompt_file})" --output-format json --mcp-config {mcp_config} --strict-mcp-config --allowedTools "Read,Grep,Glob,Write"'
node eval/llm-review/harness.mjs --conditions B --repeat 3 --out results/claude-B \
  --agent-cmd 'claude -p "$(cat {prompt_file})" --output-format json --mcp-config {mcp_config} --strict-mcp-config --allowedTools "Read,Grep,Glob,Write,mcp__causalloom"'
node eval/llm-review/harness.mjs --conditions C --repeat 3 --out results/claude-C \
  --agent-cmd 'claude -p "$(cat {prompt_file})" --output-format json --mcp-config {mcp_config} --strict-mcp-config --allowedTools "Read,Grep,Glob,Write,Bash,mcp__causalloom"'

# Codex (example only; check `codex exec --help` for your version)
node eval/llm-review/harness.mjs --conditions B --out results/codex-B \
  --agent-cmd 'codex exec --json -C {repo} -c mcp_servers.causalloom.command="node" -c mcp_servers.causalloom.args=["{causalloom_cli:raw}","mcp","{repo:raw}"] "$(cat {prompt_file})"'
```

Each run writes a JSON record with the findings, the score, wall time, the exit code, token usage (when the agent reports it on stdout) and whether the repository was modified. `summary.json` aggregates per condition:

- true positives, false positives and false negatives;
- precision, recall and F1;
- localization error in lines;
- mean wall time and mean tokens;
- parse failures.

Report the agent, model, version and date with any numbers, and run several repetitions: LLM output varies from run to run.

## Tool-only signal (no model)

`node eval/llm-review/tool-signal.mjs` runs what condition B would call first: `analyze_change`, then `change_impact`, callers for each changed symbol, and every investigation. It reports whether any located item points at each seeded defect. It measures whether the evidence is surfaced, not whether a model would use it. See `docs/verification-2026-12-15.md` for the result and its caveats.
