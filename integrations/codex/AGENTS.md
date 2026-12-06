# CausalLoom review protocol

When the user asks to review code, use CausalLoom as a deterministic evidence index before reasoning from broad repository context.

## Choose the review scope

- A pull request, branch, commit, or current working change: review the diff only.
- A named source file or module: review that path and its relevant callers/callees.
- “Whole repository”, “entire codebase”, “full audit”, or equivalent: review the repository.
- A vague “review my code”: CausalLoom selects the current diff when changes exist; otherwise it selects the repository.
- Test-only request: review the test surface separately from application code.

Prefer the native CausalLoom MCP tools when connected. The server supports MCP 2026-07-28 stateless discovery as well as legacy initialize-based clients. Start with `review_repository` using the user's natural-language request; use `list_causal_candidates` to page through the selected surface; call `investigate_finding` for every candidate that may be reportable; then use `read_source_evidence` and `explain_function` to challenge exact paths and inspect connected callers/callees. The tools read from a snapshot ID and return exact evidence spans.

If MCP is unavailable, run the CLI from the repository root:

```bash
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
