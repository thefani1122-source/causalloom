# Engineering status and next research directions

## Implemented in v0.5 (code-intelligence engine)

See [architecture.md](./architecture.md) and the measurements in [verification-2026-12-15.md](./verification-2026-12-15.md).

- Language-adapter contract with per-capability levels and stated limitations. TypeScript/JavaScript use the TypeScript compiler (semantic). Python and Rust use Tree-sitter (syntactic; cross-file binding is heuristic).
- Symbol index with stable ids. Call, import and type-hierarchy relations carry a resolution state and an evidence class.
- Incremental indexing with dependency-aware fingerprints, a disk cache outside the repository, stat-based snapshot reuse, cancellation, and recovery from interrupted builds through atomic writes and corrupt-entry tolerance.
- Change analysis from Git:
  - symbol-level classification (added, removed, modified, interface-changed, formatting-only, moved);
  - API surface and package-public changes;
  - dependency changes;
  - review units;
  - merge-base comparisons.
- Bounded change impact: callers, implementations, subtypes, tests, entry points and dangling references.
- Context packets at five depths, with budgets, omitted items and unknowns.
- Concern-specific investigations: test coverage, API compatibility, error handling, side effects, idempotency, concurrency, data flow.
- Reviewer hypotheses with status rules, and review coverage.
- Eleven new MCP tools, plus CLI commands that share the same tool layer.
- Benchmarks: performance, retrieval from real history, and an A/B/C LLM review harness with mechanism-aware scoring and human adjudication. It was run with Claude Code on 11 cases, 3 repetitions each; see `verification-2026-12-15-hardening.md`.
- Context packets enforce their budget on the final serialization; review hypotheses and coverage persist across server restarts, bound to the exact change set.
- Pyright and rust-analyzer cross-check (measurement only; nothing it learns is used): see `semantic-integration-plan.md`.

## Not done in v0.5 (next steps)

- Harder review cases. On the current 11 cases one Claude Code model found every seeded defect in every condition, so they cannot show whether CausalLoom helps. Unprompted, the model never called CausalLoom (0 of 66 runs). Next: cases taken from real regressions in larger repositories, a model or agent that uses the tools, and human adjudication of the recorded false positives.
- Semantic resolution for Python and Rust through Pyright and rust-analyzer as optional external processes, following `semantic-integration-plan.md` (change-scoped, labelled `static-derived` with provenance, conflicts shown).
- Track property reads, so renamed or removed fields reach unchanged consumers (the renamed-field case is invisible to the tools today).
- Go and Java adapters.
- Make source-to-effect analysis incremental, so whole-repository data flow is feasible on large repositories. Today it runs scoped to a bounded neighbourhood.
- Larger and more realistic review-evaluation cases taken from real regressions.
- Load declaration types of dependencies from `node_modules` when present, so calls into `rxjs`, `reflect-metadata` and the like resolve as external instead of unresolved (2,747 of 3,478 unresolved source calls on nest).
- Narrow TypeScript invalidation: a token change in a hub file re-extracts every dependent file (1,780 files, about 5.8 s on nest). Comparing exported declaration shapes before invalidating would bound this to files whose imported types changed.
- Improve retrieval for syntactic languages: on flask, CausalLoom relations ranked co-changed files worse than grep or path proximity (see verification-2026-12-15.md).

## Earlier status (v0.2)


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
