# Agent integrations

CausalLoom is a read-only analysis tool. It gives Codex or Claude Code a structured map of source-to-effect candidates, evidence spans, the review scope, and explicit coverage gaps. The agent remains responsible for checking intent, testing behavior, and deciding whether a candidate is a real defect.

## Native MCP tools (recommended)

The MCP server exposes six read-only tools and supports both MCP 2026-07-28 stateless discovery/per-request metadata and legacy initialize-based clients (2025-11-25 and 2025-06-18): `review_repository`, `inspect_repository`, `list_causal_candidates`, `read_source_evidence`, `explain_function`, and `investigate_finding`. It rescans the bounded repository for each request, but reuses its TypeScript analysis while the snapshot hash is unchanged. Modern clients discover it through `server/discover`; legacy clients use `initialize`. Source excerpts are read from the same indexed snapshot and include a snapshot ID and file hash. `investigate_finding` bundles the exact causal path, bounded source/function context, guard evidence and falsification questions into one proof dossier.

For Codex, merge [`codex/config.toml.example`](./codex/config.toml.example) into `~/.codex/config.toml`. For Claude Code, merge [`claude/.mcp.json.example`](./claude/.mcp.json.example) into the target repository's `.mcp.json`. Replace both absolute paths in the examples.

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

Copy [`claude/commands/causalloom-review.md`](./claude/commands/causalloom-review.md) to `.claude/commands/causalloom-review.md` in the target repository. Then invoke:

```text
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
