---
description: Evidence-led code review using CausalLoom; read-only unless remediation is separately requested
argument-hint: [review request, optional]
---

These steps use the review tools: start the server with `--tools=all`. With the default four tools, use `changes` and `trace` instead.

Review request: $ARGUMENTS

1. Prefer the native CausalLoom MCP tools when connected. The server supports MCP 2026-07-28 discovery/per-request metadata and legacy initialize-based clients. Call `review_repository` with `$ARGUMENTS`; if no argument was supplied, use `review my code`.
2. Page through `list_causal_candidates`. For every potentially relevant candidate, call `investigate_finding` to get its snapshot-bound proof dossier, then use `read_source_evidence` and `explain_function` to challenge the exact source, sink and connected call path. If MCP is unavailable, run `npx causalloom review . "$ARGUMENTS" --json` from the repository root.
3. Respect the selected scope. A PR/working diff is not a full-repository audit; a whole-codebase request is not limited to the current diff.
4. Treat every CausalLoom finding as a static candidate, not a confirmed bug. Inspect exact source spans and trace relevant callers, callees, control flow, state, errors, and external contracts.
5. Try to disprove each candidate. Check validator semantics and whether the value reaching the effect is actually the validated value. Run a narrow test or safe reproduction where possible.
6. Keep application findings separate from test/fixture findings. In diff mode, do not report pre-existing findings or present a changed-file-only association as proof the diff introduced the bug.
7. Report only actionable defects with severity, confidence, exact location, trigger/preconditions, expected versus actual behavior, impact, and reproduction evidence. If none survive, say no actionable issue was verified; do not claim bug-free.
8. Do not modify files during review. Only fix issues when the user explicitly asks you to implement the remediation.
