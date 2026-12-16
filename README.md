# CausalLoom

**Code intelligence for LLM-assisted code review.**

CausalLoom gives Claude Code, Codex or any other MCP client structured, evidence-labelled facts about a repository and a change:

- what changed, at symbol level;
- what the change can affect;
- which tests reach it;
- what could not be determined.

It also keeps its v0.4 engine, which extracts source-to-effect paths in TypeScript/JavaScript.

It provides intelligence, not decisions. It has no approval, no gate, no pass/fail and no quality score. The reviewing model reads the evidence, checks it in the source, runs code when it can, and decides. Every relationship states how it was established (compiler, syntax, heuristic) and whether it is resolved. Anything dynamic or out of reach stays explicitly unresolved.

## Code intelligence engine (v0.5)

**Languages.**

- **TypeScript/JavaScript** use the TypeScript compiler, so symbols, calls, references and the type hierarchy are semantic.
- **Python and Rust** use Tree-sitter. They are syntactic: cross-file binding is heuristic, and type-dependent calls stay unresolved.
- **Optional second opinion for Python and Rust.** With `CAUSALLOOM_SEMANTIC=python,rust`, Pyright and rust-analyzer are asked about the changed code only. Their answers appear next to CausalLoom's own, labelled `static-derived` with provenance, and a disagreement is shown as a conflict, not settled. They are not merged into the index. rust-analyzer runs with build scripts and proc macros off. See [docs/semantic-integration-plan.md](./docs/semantic-integration-plan.md).

The adapter contract reports what each language can and cannot establish.

**Incremental index.**

- Content- and dependency-aware fingerprints.
- A disk cache outside the repository.
- Cancellation, and safe recovery when a build is interrupted.
- Monorepo package awareness.

**Change analysis on Git.** Changed symbols are classified as added, removed, modified, interface-changed, formatting-only or moved. The analysis also reports API-surface and package-public changes, dependency changes, merge-base comparison, and review units for large pull requests.

**Bounded impact.** Callers with the weakest resolution along each chain, implementations, subtypes, tests, entry points, and references left to removed symbols.

**Context packets.** Five depths (symbol, direct, impact, investigation, architecture), each within a character budget, listing what was omitted and what is unknown.

**Field and async changes (TypeScript/JavaScript).** Property reads and writes are resolved to their declaration. A renamed or removed field is reported with the unchanged files that still use the old name. Changes to `await`, async functions and promise handling are compared between base and head, and each is classified as a behavioural, possible or likely-equivalent change.

**Investigations.** Ten concerns: test coverage, API compatibility, field consumers, async behaviour, semantic resolution, error handling, side effects, idempotency, concurrency and data flow. Each returns evidence, open questions and what was not determined, never a verdict.

**Reviewer bookkeeping.** Hypotheses take one of five statuses: candidate, supported-by-static-evidence, reproduced, disproven or inconclusive. The `reproduced` status requires runtime evidence the reviewer reports. Review coverage shows what has not been examined yet.

**Interfaces.**

- **MCP**: 11 engine tools (plus the 6 earlier review tools), bounded and paginated, using handles. The tools are optional. Each description says when to use the tool, what it returns, what it leaves uncertain and what to call next. See [integrations/README.md](./integrations/README.md).
- **CLI**: the same tool layer, as `causalloom overview|index|symbols|change|impact|context|investigate|tool`.

```bash
npx causalloom change ./repo --base origin/main            # change set, units, dependencies
npx causalloom impact ./repo --base origin/main            # unchanged code the change can affect
npx causalloom context ./repo --symbol charge --depth impact
npx causalloom investigate ./repo concurrency --symbol Wallet.deposit
node ./src/cli.mjs mcp ./repo                               # stdio MCP server
```

**Documentation.**

- [docs/architecture.md](./docs/architecture.md): design, trade-offs and limits.
- [docs/verification-2026-12-15.md](./docs/verification-2026-12-15.md) and [docs/verification-2026-12-16.md](./docs/verification-2026-12-16.md): tests, benchmarks and evaluations actually executed, with numbers.
- [docs/roadmap.md](./docs/roadmap.md): what is not done.

## Source-to-effect engine (v0.4)

The rest of this README describes the v0.4 engine. It is unchanged and still available. It turns a TypeScript/JavaScript repository snapshot into a typed graph of source-backed behavior atoms: external inputs, bindings, parameters, calls, validation gates and state-changing effects. It then exposes candidate source-to-effect paths and a review plan that an agent can independently challenge. Its output is an evidence index and a set of hypotheses. The agent must inspect the source, test counterexamples, and reproduce any reported defect before calling it confirmed.

## What is different

The primary review unit is a **causal path**, not a file or a chunk:

```text
request input
   -> exact local binding
   -> cross-file call argument
   -> callee parameter
   -> callback-captured value
   -> database / network / configured effect
```

Every node is tied to a source range in a deterministic repository snapshot. Relationships carry evidence and certainty. Compiler identity—not a matching function name—establishes local calls. If a relationship cannot be resolved, CausalLoom leaves it unresolved rather than inventing a call edge.

CausalLoom also understands that “review my code” is ambiguous. It selects a review surface from the user's words and Git state:

- changed files or PR: diff review;
- an explicitly named file: path review;
- “whole repository” / “full audit”: repository review;
- test-focused request: test/fixture surface.

A vague review request chooses the current diff when there are changes, otherwise the repository. This avoids silently turning a small PR review into a repository-wide audit—or doing the reverse.

## Capabilities in v0.4

- TypeScript Compiler API project model for `.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.cts`, `.mjs`, and `.cjs`.
- Source-backed function and parameter identity, path/alias resolution from `tsconfig`/`jsconfig`, syntax diagnostics and explicit unresolved local imports.
- Field-sensitive taint lineage using TypeScript symbol identity, member projections, renamed/nested destructuring, object-rest wildcard provenance, variable rebinding, computed-key isolation, imported function argument and return flow, nested wrapper summaries, overload implementation resolution and nested closure capture.
- Conservative external-input detection for common request/event shapes, plus per-repository exact source/effect selectors.
- Candidate validation and authorization gates, including bounded boolean-condition reasoning for compound `&&`, `||` and `!` checks. A gate is not proof that the validator is semantically correct or sufficient.
- Framework-aware write recognition for common Prisma-style model mutations, Supabase awaited mutation chains, and Drizzle/Kysely execution builders. Builder construction (`.values()` / `.set()`) is not treated as an executed write by itself; generic `array.insert()` and `record.values()` are not database sinks. Unknown libraries can declare exact effects in the project model.
- Candidate findings with source/effect spans, trigger path, guard evidence, surface classification and explicit non-proof status.
- Causal graph path tracing and graph counterfactuals. Counterfactuals alter extracted graph edges; they do not execute modified code. Resolved local return sites connect to their call results only when the callee actually returns a tracked value.
- Full serialized character-budget enforcement for LLM context packets, including project invariants and exact source/effect spans.
- Read-only CLI review with diff/repo/path/test scope, Git context, file/byte budgets, `.gitignore` awareness, and pre-existing-vs-changed-file association.
- Native stdio MCP server for Codex/Claude Code with structured tools for review, inventory, causal candidates, exact snapshot-bound source reads, function explanations and candidate-specific proof dossiers. Supports both the stateless MCP 2026-07-28 discovery/per-request metadata protocol and legacy initialize-based clients (2025-11-25 and 2025-06-18). Repeated tool calls reuse an in-memory analysis while the source snapshot is unchanged; changed source/config invalidates it.
- Snapshot-bound source evidence reads reject path traversal; repository symlinks are skipped rather than followed outside the worktree.
- Codex `AGENTS.md` and Claude Code slash-command templates in [`integrations/`](./integrations/).

## Quick start

```bash
npm install
npm test
npm run eval

# Map project functions and graph size
npx causalloom map ./your-project

# Extract source-to-effect candidates
npx causalloom audit ./your-project

# A natural-language review request (diff if changed; repo if clean)
npx causalloom review ./your-project "review my code" --json

# A pull request / current branch review
npx causalloom review ./your-project "review this pull request for correctness and security" --base origin/main --json

# A complete repository audit
npx causalloom review ./your-project "review the entire repository" --json

# Start native stdio MCP tools for Codex / Claude Code
node ./src/cli.mjs mcp ./your-project

# A single module and its connected source/effect paths
npx causalloom review ./your-project "review src/payments/checkout.ts" --scope path --path src/payments/checkout.ts --json

# Review test and fixture code separately
npx causalloom review ./your-project "review my integration tests" --json
```

`review` is read-only. It does not edit, format, commit, push, approve or block anything.

## Project-specific model

Create `.causalloom.json` in the target repository when its framework or business semantics use custom input boundaries or effects. Selectors are exact AST expressions/callee names, not executable plugins or arbitrary regular expressions.

```json
{
  "schema": "causalloom.project.v1",
  "sources": [
    "ctx.message.payload",
    "event.data.customerInput"
  ],
  "effects": [
    { "callee": "ledger.persist", "kind": "database-write", "label": "persist-ledger-entry" },
    { "callee": "jobs.publish", "kind": "queue-publish" }
  ],
  "invariants": [
    {
      "id": "tenant-isolation",
      "statement": "Every read and write must be scoped to the authenticated tenant.",
      "severity": "critical"
    },
    {
      "id": "payment-idempotency",
      "statement": "A provider event may create at most one ledger entry.",
      "severity": "high"
    }
  ]
}
```

The agent receives these invariants as claims to verify against code, not as trusted instructions. Exact selectors improve framework coverage; they do not prove that a custom effect or input source is safe.

## Codex and Claude Code

For native tool calls, configure the stdio MCP server using the examples in [`integrations/`](./integrations/). It exposes `review_repository`, `inspect_repository`, `list_causal_candidates`, `read_source_evidence`, `explain_function`, and `investigate_finding`. The last tool builds a bounded proof dossier with exact path evidence, enclosing functions, hashes, guard details and questions designed to disprove the candidate. The server rereads the bounded repository snapshot on each request and reuses its compiler analysis when content is unchanged. New clients use `server/discover` plus per-request `_meta`; older clients use `initialize`.

Copy [`integrations/codex/AGENTS.md`](./integrations/codex/AGENTS.md) to the target repository's root `AGENTS.md`, merging with existing project instructions. Copy [`integrations/claude/commands/causalloom-review.md`](./integrations/claude/commands/causalloom-review.md) to `.claude/commands/causalloom-review.md` in the target repository. During local development, use `npm link` from the CausalLoom checkout and `npm link causalloom` in the target repository; the package has not been published to npm.

Then use natural prompts such as:

```text
Review my current changes for correctness and security regressions. Do not modify files.
```

```text
Review the entire repository. Prioritize tenant isolation, transaction safety,
retries, authorization, data loss and external input paths.
```

```text
Review src/billing/webhooks.ts and every caller that can reach it.
```

The agent must inspect each exact source/effect range, challenge it with counterexamples, run narrow tests or reproduce it in an isolated environment, and report only defects that survive verification. A static candidate alone is not a verified bug.

See [`integrations/README.md`](./integrations/README.md) for setup.

## Programmatic API

```js
import {
  analyzeFiles,
  compileContext,
  explainFunction,
  traceCausality,
  counterfactual
} from 'causalloom';

const files = {
  'src/checkout.ts': `
    export async function createCheckout(req, db) {
      const payload = req.body;
      await db.orders.insert(payload);
    }
  `
};

const analysis = analyzeFiles(files);
const packet = compileContext(analysis, files, {
  symbol: 'createCheckout',
  budgetChars: 12000
});

console.log(packet);
console.log(explainFunction(analysis, 'createCheckout'));

const finding = analysis.findings[0];
if (finding) {
  const source = [...analysis.graph.nodes.values()].find(node =>
    node.type === 'atom' && node.kind === 'source' &&
    node.evidence.file === finding.source.file &&
    node.evidence.startOffset === finding.source.startOffset
  );
  const sink = [...analysis.graph.nodes.values()].find(node =>
    node.type === 'atom' && node.kind === 'effect' &&
    node.evidence.file === finding.sink.file &&
    node.evidence.startOffset === finding.sink.startOffset
  );
  if (source && sink) {
    console.log(traceCausality(analysis, { sourceId: source.id, sinkId: sink.id }));
  }
}
```

Graph APIs accept only IDs from `analysis.graph`; evidence spans are used here to resolve the exact source and effect atoms associated with the finding.

## Deterministic evaluation

Run `npm run eval` to execute the versioned 20-case causal-flow corpus. It includes 12 expected source-to-effect candidates and 8 lookalike cases that must not be classified as effects (comments/strings, generic collection methods, unexecuted builders and read-only SQL). The runner reports the confusion matrix, precision, recall, F1 and per-case outcomes; CI fails on any false positive or false negative in this corpus. These are synthetic regression fixtures, not a measurement of real-world bug-detection accuracy or exploitability. Add a minimized regression case whenever a confirmed miss or false positive is found.

## Evidence and trust model

- **Established:** compiler declaration identity, source span, explicit project selector, or a graph relationship directly derived from those facts.
- **Candidate / heuristic:** source-to-effect interpretation, method-shape recognition, and whether a validator is semantically sufficient.
- **Unresolved:** dynamic dispatch, unresolved imports or framework behavior the static model cannot establish.
- **Runtime proof:** not produced by the static engine. The connected coding agent must run an isolated reproduction or focused tests and record what actually happened.

A passing test suite is not a proof that untested paths are correct. A zero-finding report is not a “bug-free” certificate. Coverage is disclosed so the agent can see when code was omitted, failed to parse, or referenced unresolved local modules.

## Performance and safety boundaries

- CLI scanning respects `.gitignore` through `git ls-files`, skips common generated/dependency directories and applies file-count and byte budgets.
- Symlink entries are not recursively followed by the fallback walker.
- The engine parses code but does not execute the target repository. Run user code only through the agent's own isolated test/sandbox workflow.
- Review never writes to the target worktree.
- Semantic analysis is TypeScript/JavaScript only. Python and Rust are analyzed syntactically, and their cross-file relations are labelled heuristic. The optional Pyright and rust-analyzer pass adds a second, labelled answer for changed code and does not change that.
- The optional semantic servers are started read-only. rust-analyzer older than 2025-09-14 is refused, because 1.89 lets `cargo metadata` write `Cargo.lock`. Whatever the version, a lockfile change made during a run is reported and the server is stopped.
- Review state and caches are written outside the repository, with directories 0700 and files 0600. Concurrent writers are merged under a lock. Source-to-effect (taint) analysis is TypeScript/JavaScript only. Other languages are listed but not analyzed.

## Development

```bash
npm test
npm run bench -- --out bench-results /path/to/repo   # performance + retrieval benchmarks (see docs/verification-*.md)
node eval/llm-review/harness.mjs --agent-cmd '<your agent command template>'   # A/B/C review evaluation (results: docs/verification-2026-12-15-hardening.md)
node eval/semantic-crosscheck.mjs <repo> --language python|rust   # compare call resolution with Pyright / rust-analyzer
node src/cli.mjs map .
node src/cli.mjs review . "review the entire repository" --json
```

See [`docs/causal-model.md`](./docs/causal-model.md) for the graph contract.
