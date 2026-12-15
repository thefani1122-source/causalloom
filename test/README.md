# Tests

`npm test` runs every `*.test.mjs` file with Node's built-in test runner. All suites are plain source
files; nothing is decompressed or generated at test time. Suites that need Git create temporary
repositories and remove them afterwards; nothing is written to this checkout.

- `engine.test.mjs`: legacy source-to-effect engine (semantic identity, cross-file flow, guards, context budget) and the MCP server's legacy tools and protocol handling.
- `intel.test.mjs`: snapshots and stat reuse, path classification, stable symbol ids, the TypeScript, Python and Rust adapters, dependency fingerprints, incremental rebuild with the disk cache (including corrupt entries and cancellation), context packet budgets, investigations, and subtype impact.
- `change.test.mjs`: change sets on real Git history (symbol classification including moves, API surface, dependencies, hunks, merge base, review units), impact on unchanged callers and tests, dangling references, working-tree staleness, and Python changes.
- `mcp.test.mjs`: the engine tools over a real stdio MCP subprocess. Covers the review workflow from change set to coverage, hypothesis consistency rules, pagination, argument and path validation, stale handles, and cancellation of a queued request.
- `cli.test.mjs`: the engine CLI commands (`change`, `impact`, `context`, `index`, `tool`) and their error reporting.
- `llm-eval.test.mjs`: the A/B/C review-evaluation harness. Each seeded defect is executed to prove it is real, and decoys are checked to be correct. Also covers scoring and usage parsing, an end-to-end harness run with a stub agent (no model), and the tool-only evidence check.
- `cli-review.test.mjs`, `review-intent.test.mjs`, `project-config.test.mjs`, `evaluation.test.mjs`: legacy CLI review, intent selection, project configuration and the synthetic source-to-effect corpus.

Benchmarks (`npm run bench -- --out <dir> <repo>...`) are not part of `npm test`; see `docs/verification-2026-12-15.md`.
