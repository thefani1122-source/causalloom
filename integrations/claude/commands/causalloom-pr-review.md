---
description: Review a pull request or branch with CausalLoom's change analysis, impact and context tools; read-only
argument-hint: [base branch, default origin/main] [focus, optional]
---

Base and focus: $ARGUMENTS

You are the reviewer. CausalLoom supplies evidence about the change; it does not decide anything and it is not a gate.

1. Call `repository_overview` once. Note which languages are semantic (TypeScript/JavaScript) and which are syntactic-only (Python, Rust: call relations are heuristic, type-dependent calls are unresolved).
2. Call `analyze_change` with the base from the arguments (default `origin/main`; omit `head` to review the working tree, or pass `HEAD`). Read the units, dependency changes and the suggested order.
3. For each source unit, in order: `get_context {unit, depth: "direct"}`. Go to `depth: "impact"` or call `change_impact {unit}` when signatures, exported names, interfaces or behaviour used by other code changed. Expand `omitted` items only when needed.
4. Use `investigate` for specific questions a unit raises (api-compatibility, error-handling, concurrency, idempotency, side-effects, test-coverage, data-flow). Treat its evidence as leads.
5. Confirm everything you rely on with `read_source`. A `heuristic-inference` relation must be checked in source. `unresolved` means the analysis does not know, not that there is no relation.
6. Record suspected defects with `record_hypothesis`. Mark one `reproduced` only after running a test or script yourself (in a scratch location, never modifying the repository), and include what you ran and saw as `runtime-verified` evidence. Mark disproven ideas `disproven` with the reason.
7. Before writing the review, call `review_coverage`. Examine high-attention units or symbols you skipped, or say in the review that you did not examine them. Mention the uncertainty it lists (unresolved calls in changed code, files not analyzed).
8. Report only defects you can support, each with file and line, trigger, expected vs actual behaviour, impact, and whether it was reproduced. Say what you did not cover. Do not claim the change is correct or bug-free, and do not modify files.
