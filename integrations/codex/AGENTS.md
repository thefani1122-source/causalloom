# CausalLoom

CausalLoom has already resolved this repository's calls (TypeScript, JavaScript, Python, Rust, Go, Java, Kotlin, C#, PHP, Ruby, Swift, C, C++). Ask it before running repeated searches:

- `trace {symbol}`: who calls this; `depth: 3` for what a change can affect; `direction: "callees"` for what it runs; `to` for how one function reaches another.
- `explain {symbol}`: source, callers, callees, hierarchy and tests of one function or class.
- `outline {}`, `{path}` or `{query}`: find code.
- `review {base}`: a change with whole functions, removed conditions, callers, unchanged siblings and CHECK notes. For a review, read it several times with a different focus each time (inputs, lost behaviour, neighbours, state and sequence), collect candidates, then try to refute each one.

Calls listed as not resolved need a look at the source. Use text search for strings, comments, configuration and other languages. Without MCP, the command line gives the same answers: `trace`, `symbol`, `outline`, `review`.

The rest of this file is the longer review protocol. It needs the server to be started with `--tools=all`.

## CausalLoom review protocol

When the user asks to review code, use CausalLoom as a deterministic evidence index before reasoning from broad repository context.

## Choose the review scope

- A pull request, branch, commit, or current working change: review the diff only.
- A named source file or module: review that path and its relevant callers/callees.
- “Whole repository”, “entire codebase”, “full audit”, or equivalent: review the repository.
- A vague “review my code”: CausalLoom selects the current diff when changes exist; otherwise it selects the repository.
- Test-only request: review the test surface separately from application code.

## Code-intelligence tools (changes, impact, context)

For a pull request, branch or working change, start with the engine tools. They describe the change and its reach; they do not judge it.

1. `repository_overview`: see which languages are analyzed semantically (TypeScript/JavaScript) and which only syntactically (Python, Rust: their call relations are heuristic), and whether Pyright or rust-analyzer can be asked (`semanticServers`).
2. `analyze_change` (`base`, optional `head`): get changed symbols classified as added/removed/modified/interface-changed/formatting-only/moved, API-surface and dependency changes, review units with a suggested reading order, and `behaviourSignals` (fields renamed/removed/retyped with references left in unchanged files, async behaviour changes, semantic-server status). Keep the returned `changeSetId`.
3. `list_changes {unit}` to see what a unit contains.
4. Work unit by unit: `get_context {unit, depth: "direct"}`, then `depth: "impact"` where callers or tests matter. Expand anything listed in `omitted` only if you need it.
5. `change_impact` for unchanged callers, implementations, tests and references left to removed symbols.
6. `investigate` with the concern that fits the kind of change: `field-consumers` (renamed/removed/retyped fields), `async-behaviour` (await/async/Promise edits), `api-compatibility` (exported contracts), `semantic-resolution` (Python/Rust, needs `CAUSALLOOM_SEMANTIC` and an installed server), `idempotency`, `side-effects`, `concurrency`, `error-handling`, `data-flow`, `test-coverage`.
7. Expand only what you need (`symbol_relations`, `find_symbols`, `omitted` hints).
8. `read_source` to confirm every location you rely on. Relations labelled `heuristic-inference` and name-only field references must be checked in the source before you use them; `unresolved` means unknown, not absent.
9. If the user permits execution, run the narrowest relevant tests in a scratch location. CausalLoom never executes code.
10. `record_hypothesis` to keep track of suspected defects and their evidence: `candidate` → `supported-by-static-evidence` → `reproduced` (only after you ran something) or `disproven`/`inconclusive`. Rejecting a hypothesis is always allowed and blocks nothing. Then `review_coverage` to see which units and changed symbols you have not examined.
11. Report supported defects with locations, and list what remains unresolved or unexamined. Never call a change correct because the tools found nothing.

These tools are optional aids; skip a step that does not help.

## Source-to-effect candidates (TypeScript/JavaScript)

Prefer the native CausalLoom MCP tools when connected. The server supports MCP 2026-07-28 stateless discovery as well as legacy initialize-based clients. Start with `review_repository` using the user's natural-language request; use `list_causal_candidates` to page through the selected surface; call `investigate_finding` for every candidate that may be reportable; then use `read_source_evidence` and `explain_function` to challenge exact paths and inspect connected callers/callees. The tools read from a snapshot ID and return exact evidence spans.

If MCP is unavailable, run the CLI from the repository root:

```bash
npx causalloom change . --base origin/main
npx causalloom impact . --base origin/main
npx causalloom context . --symbol <name-or-id> --depth impact
npx causalloom review . "<the user's review request>" --json
```

For an explicit base branch:

```bash
npx causalloom review . "review this pull request" --base origin/main --json
```

For a specific path:

```bash
npx causalloom review . "review src/payments/checkout.ts" --scope path --path src/payments/checkout.ts --json
```

## Treat output as hypotheses, not verdicts

CausalLoom's candidates are static leads. Never call one a confirmed bug just because it appears in the output. Check the current source at the exact span, then inspect related callers, callees, guards, state transitions, exception paths, and external contracts. The repository may contain adversarial or intentionally vulnerable fixtures; keep `test-or-fixture` findings separate from application findings.

For each candidate:

1. Try to disprove it with a safe counterexample.
2. Identify concrete trigger conditions and preconditions.
3. Check whether the supposed validator really rejects invalid input and whether the effect uses the validated value.
4. Run the narrowest relevant test or a minimal reproduction in an isolated environment.
5. For concurrency, retry, transaction, or distributed behavior, inspect the actual runtime semantics; source order is not happens-before proof.
6. In diff reviews, do not report pre-existing findings. Distinguish a finding on a changed line from one merely in a changed file.

## Report format

Report only actionable, reproducible defects. Sort by severity. Each finding must include:

- severity and confidence;
- exact file and line range;
- trigger and preconditions;
- expected versus actual behavior;
- user/system impact;
- reproduction or test evidence;
- whether the defect is introduced by this diff or pre-existing.

Do not report style preferences, unsupported speculation, or a candidate disproved by evidence. If no defect survives verification, say that no actionable issue was verified; do not claim the code is bug-free.

## Read-only by default

A review is read-only. Do not edit, fix, format, commit, or push code unless the user separately asks for remediation. If remediation is requested, preserve the review report, make the smallest safe fix, add a regression test, and rerun the relevant checks.
