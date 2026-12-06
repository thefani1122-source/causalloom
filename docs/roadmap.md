# Engineering status and next research directions

## Implemented in v0.2

- TypeScript Compiler API project model with in-memory source snapshots, path aliases and parse diagnostics.
- Compiler-identity based local bindings, same-repository calls, call argument to callee parameter propagation, overload implementation resolution and nested callback capture.
- Source/effect candidate model, narrow fail-closed guard recognition, project-specific exact source/effect selectors and invariant context.
- Bounded LLM context serialization, full repository/diff/path/test review scopes, pre-existing finding association, and application vs fixture separation.
- Codex `AGENTS.md` and Claude Code slash-command review protocols.
- Regression tests for semantic identity, cross-file flow, guard counterexamples, source/sink precision, review intent and read-only Git review behavior.

## Further engineering directions

These are not capabilities that v0.2 claims to have. They are the next distinct research problems.

### State and temporal semantics

- Track property-level reads/writes and field-sensitive state transitions.
- Model suspension points, locks, atomicity and happens-before relationships rather than relying on source order.
- Detect read-check-await-write, stale-read and retry/idempotency candidates.
- Add cross-snapshot causal deltas and invalidation cones.

### Runtime evidence

- Add opt-in instrumentation adapters and correlate static atoms to runtime spans.
- Bind observed state mutations to source-level effects.
- Store scenario-specific traces and distinguish not-executed from failed paths.

### Counterfactual experiments

- Derive controlled fault-injection scenarios from causal candidates.
- Execute only in disposable isolated sandboxes.
- Compare baseline and altered traces; record inputs, environment, snapshot, observed trace and expected invariant.

### Language and system boundaries

- Define adapters for Python, Go, Rust, Java and other ecosystems.
- Normalize language-specific facts into the same causal graph schema.
- Add process, RPC, queue and service-boundary edges from runtime trace evidence.

### Quality measurement

- Evaluate against curated vulnerability and real-regression datasets.
- Track precision, recall, false-positive rate, path coverage, analysis time and memory across repository sizes.
- Publish per-language and per-framework coverage rather than one global accuracy claim.
