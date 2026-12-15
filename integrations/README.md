# Agent integrations

CausalLoom is a read-only analysis tool. It gives Codex or Claude Code a structured map of source-to-effect candidates, evidence spans, the review scope, and explicit coverage gaps. The agent remains responsible for checking intent, testing behavior, and deciding whether a candidate is a real defect.

## Native MCP tools (recommended)

The stdio MCP server exposes 17 read-only tools.

**Code-intelligence engine (v0.5).** Change analysis and large-pull-request review for TypeScript/JavaScript (semantic, via the TypeScript compiler), Python and Rust (syntactic, with heuristic cross-file binding):

| tool | what it returns |
|---|---|
| `repository_overview` | snapshot identity, Git state, languages, what each language adapter can and cannot establish, resolution statistics |
| `find_symbols` | symbol ids (`s:…`) by name, qualified name or path |
| `symbol_relations` | callers, callees, implementations, supertypes, references, importers, imports, transitive callers; each edge with resolution, method and evidence class |
| `read_source` | exact lines from the indexed snapshot with the file hash |
| `analyze_change` | change set (`c1…`): classified symbol changes, API surface, dependencies, review units (`u1…`), suggested reading order |
| `list_changes` | paginated changed symbols or files, filtered by unit, status or API surface |
| `change_impact` | bounded impact on unchanged code: callers, implementations, tests, entry points, references left to removed symbols |
| `get_context` | a context packet at depth symbol, direct, impact, investigation or architecture, within a character budget, listing what was omitted and what is unknown |
| `investigate` | evidence, open questions and what could not be determined for one concern: test-coverage, api-compatibility, error-handling, side-effects, idempotency, concurrency or data-flow |
| `record_hypothesis` | the reviewer's own hypotheses with status (candidate, supported-by-static-evidence, reproduced, disproven, inconclusive) and evidence kept by class |
| `review_coverage` | what has and has not been examined this session, and where the analysis was uncertain |

**Source-to-effect review (v0.4, TypeScript/JavaScript).** `review_repository`, `inspect_repository`, `list_causal_candidates`, `read_source_evidence`, `explain_function`, `investigate_finding`. These return causal candidates from external input to state-changing effects, with guard evidence and proof dossiers.

**Protocol and behaviour.**

- MCP 2026-07-28 stateless discovery (`server/discover`, per-request `_meta`) and legacy `initialize` clients (2025-11-25, 2025-06-18) are both supported.
- Requests can be cancelled with `notifications/cancelled`.
- Responses are paginated and capped at 150,000 characters.

**Setup.** For Codex, merge [`codex/config.toml.example`](./codex/config.toml.example) into `~/.codex/config.toml`. For Claude Code, merge [`claude/.mcp.json.example`](./claude/.mcp.json.example) into the target repository's `.mcp.json`. Replace both absolute paths in the examples.

**First call on a large repository builds the index.** Measured cold times on this project's benchmark machine were about 11 s for NestJS (2,380 TypeScript files). Later calls reuse the index in memory and on disk. Allow a tool timeout of at least 120 s. The facts cache lives in `CAUSALLOOM_CACHE_DIR`, or `~/.cache/causalloom` if that is unset, never inside the repository. Review hypotheses and coverage are saved there too. After a server restart, `analyze_change` restores them only for the identical change set: same effective base commit, head and head snapshot. `reviewState` in its response says whether it did.

Start manually with `node /absolute/path/to/causalloom/src/cli.mjs mcp /absolute/path/to/target-repository`. MCP uses stdio; do not redirect protocol stdout to a log file.

## Codex

Copy [`codex/AGENTS.md`](./codex/AGENTS.md) into the target repository's root as `AGENTS.md` (or merge its rules into the existing file). Codex automatically reads repository instructions from `AGENTS.md`.

Ask Codex naturally:

```text
Review my current changes for correctness and security regressions. Do not modify files.
```

```text
Review the entire repository. Prioritize auth boundaries, tenant isolation,
transaction safety, retries, data loss, and externally reachable inputs.
```

```text
Review src/billing/webhooks.ts and every caller that can reach it.
```

## Claude Code

Copy [`claude/commands/causalloom-review.md`](./claude/commands/causalloom-review.md) and [`claude/commands/causalloom-pr-review.md`](./claude/commands/causalloom-pr-review.md) to `.claude/commands/` in the target repository. `/causalloom-pr-review` walks a pull request through the change set, review units, impact and coverage; `/causalloom-review` runs the source-to-effect review. Then invoke:

```text
/causalloom-pr-review origin/main
/causalloom-review Review this PR for bugs introduced by the change.
```

## Install and run

During local development, link the checkout so the agent can invoke its CLI (the MCP server can also be started directly from the source path):

```bash
# Run inside the CausalLoom checkout
npm install
npm link

# Run inside the target repository
npm link causalloom
```

After the package is published to npm, a normal `npm install --save-dev causalloom` can be used. Until then, install from the Git URL once the standalone repository has been pushed, or keep the local link.

Then run:

```bash
npx causalloom review . "review my code" --json
```

No source files are changed by review. It does not approve or block a pull request by itself. Keep CI, tests, branch protection and human review enabled.
