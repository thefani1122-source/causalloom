# A/B/C evaluation of LLM code review

This directory measures whether CausalLoom improves an LLM's code review. It compares three conditions on the same cases:

| condition | the agent has |
|---|---|
| A | its normal tools: read files, search, git |
| B | A plus the CausalLoom MCP server |
| C | B plus permission to run the case's tests and small scripts (runtime evidence) |

**Status.** The harness, cases and scorer are implemented and tested (`test/llm-eval.test.mjs`): each seeded defect is executed to prove it is real, and the pipeline runs end to end with a stub agent. **No real model has been evaluated yet.** The environment where this was built had no access to a model API. There are no results to report until someone runs it.

## Cases

`cases.mjs` holds small runnable repositories, in JavaScript and Python, with a base commit and a change that introduces known defects:

- a caller not updated after a signature change;
- a dropped promise;
- a lost update across an `await`;
- a non-idempotent retry;
- a `None` dereference after a return-type change.

One case also contains a correct decoy refactor, which measures false positives. Defect locations are computed from code snippets.

These are seeded defects in tiny repositories. Results on them show behaviour on these cases only; they do not predict accuracy on real pull requests. Add cases from real regressions before drawing general conclusions.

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
