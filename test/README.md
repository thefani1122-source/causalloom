# Tests

`npm test` runs every `*.test.mjs` file with Node's built-in test runner. All suites are plain source
files; nothing is decompressed or generated at test time.

- `engine.test.mjs` — taint/data-flow engine regression suite (semantic identity, cross-file flow, guards, context budget).
- `intel.test.mjs` — repository snapshot, language adapters, symbol index and relation queries.
- `change.test.mjs` — diff parsing, changed-symbol mapping, impact, review units and context packets on real temporary Git repositories.
- `mcp.test.mjs` — MCP protocol and tool contracts over a real stdio subprocess.
- `cli-review.test.mjs`, `review-intent.test.mjs`, `project-config.test.mjs`, `evaluation.test.mjs` — CLI and configuration behaviour.
