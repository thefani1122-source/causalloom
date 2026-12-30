# Engineering status and next research directions

## Added in v0.10 (2026-12-30)

From a second report by the same project, which wants to replace three tools of its own. It tested v0.8; its first two points were closed in v0.9.

| Asked | Now |
|---|---|
| Index `src/build` | Done in v0.9: `outline src/build` works and `trace runLocalAgent` finds both users |
| Follow dynamic imports | Done in v0.9: `hooksCommand` has 1 caller, `readSandboxProjectKeys` 2, as expected in the report |
| Impact in the default tools | `trace` names what no test reaches and the routes and commands served; functions handed over as a value no longer end the chain |
| Python and Rust in the index | Was there; the file filter the report read belongs to the older source-to-effect review |
| `include` and `exclude` | `.causalloom.json` |
| In-process API, no clash with the host's TypeScript | `createEngine(root)`; one shared copy with TypeScript 6 |
| `unused` | New tool, the fifth |
| Preview of a removed parameter | `trace` with `without` |

`unused` was checked on five repositories against a plain word search, which found the first version wrong in several ways: members of returned objects, registrations that run on load, `$lib` aliases, Python offsets and Expo routes. In the reporting project (586 code files, 4,144 symbols) the final version lists 134 symbols without reference, 79 of them certain. For the 68 of these that are not merely used by other unused code, the word search agreed on 62, and the other 6 share a name with something else. 827 exports are used only in their own file. The tool this replaces reported 524 findings there; of ten sampled, none was dead code.

Not checked: how much dead code it misses, and `unused` in the nine typed languages, where any use of the same name counts as a reference.

## Added in v0.9 (2026-12-30)

From a report by an agent that used the plugin on a real project. No new tools.

| Reported | Checked | Now |
|---|---|---|
| Every folder named `build` is skipped, `src/build/` too | True, in three places, and the answer blamed the language | Read, unless the content shows a build wrote it |
| Dynamic imports are missing | In part: `m.run()` was followed, `const { run } = await import()` and `lazy()` were not | Followed; computed paths are named as unknown |
| No link between tests and code | In part: only direct calls | Also through other code, and through a route or event; lines a coverage report missed |
| No link between backend and frontend | In part: literal names only, one checkout | Constants are followed; a second checkout with `--with` |
| Who reads an environment variable or a column | True | `explain NAME`, `explain table.column` |
| Why code was made (git history) | True | Last commits of the function in `explain` |
| It does not say what it did not see | True | In `outline`, and beside caller lists |

Found while checking:

- In a running server, an import of a file that did not exist yet stayed unresolved after the file was created. An agent that adds a file met this every time.
- In open-webui, 248 of 344 exported TypeScript and JavaScript functions had no caller in the answer although Svelte components use them. The components are now listed. For three functions the count was compared with a separate text search and was equal.

Not done: embeddings (a model download and a second index, without evidence that they help an agent that can search), calls inside Vue and Svelte components as graph edges, and any test of whether this makes a model find more bugs.

## Added in v0.8 (2026-12-27)

Measured in [verification-2026-12-27.md](./verification-2026-12-27.md).

- Go, Java, Kotlin, C#, PHP, Ruby, Swift, C and C++, through one typed adapter and a description per grammar.
- Links that are not calls: routes and requests, tables and queries, events and handlers, environment variables; files that change together; lines the last test run missed.
- Notes after a file is read or edited (Claude Code hook, never blocks).

Not done:

- **The effect of notes on edits is not measured.** On reading tasks they made no difference.
- Links are patterns: event names held in constants, Rails `resources`, gRPC, GraphQL and routes built at run time are not linked.
- Runtime traces are not read, only coverage reports. Data flow inside functions exists for TypeScript and JavaScript only.
- Dart and Scala are not indexed. C#, PHP, Ruby, Swift, Kotlin, C and C++ have not been compared with a compiler.

## Added in v0.6 (2026-12-25)

See [verification-2026-12-25.md](./verification-2026-12-25.md).

- `review`: a change with whole functions, callers, siblings and CHECK notes; the `review-change` skill with four independent readings and a checker.
- Four compact text tools by default; the 17 review tools behind `--tools=all`.
- Self-contained plugin for Claude Code, `causalloom config` for other agents, the same answers on the command line.
- Graph: calls inside closures count for the enclosing function, inherited constructors, accessors, JSX, decorators, callbacks, `super`; type inference for Python and Rust receivers; module augmentation; crate names.

Not done:

- **Answer quality on open questions is not measured**, only cost. That needs graded answers.
- **Bug finding**: measured on real changes, see [verification-2026-12-26-review.md](./verification-2026-12-26-review.md). Independent readings plus a check help; a contribution of the tools themselves is not shown. Next: judge the correctness of all findings, let reviewers run code, repeat with a strong model.
- Python flow: a name that is bound to different types one after the other is unknown everywhere in the function, and `isinstance` does not narrow. Values from untyped containers stay unknown.
- Rust: `.into()` and `.to_string()` are not linked to the `From` and `Display` implementations they run.
- TypeScript: dependency injection by token, and calls into packages whose types are not in the repository.
- Cold index time and memory (12 s and 0.8 GB on NestJS). The language service could be started per package.
- The configurations for Codex, Cursor, VS Code, Gemini CLI and opencode have not been run in those agents.

## Added after v0.5 (2026-12-16; package version unchanged)

See [verification-2026-12-16.md](./verification-2026-12-16.md).

- **Property and field references (TypeScript).** Reads and writes of properties are resolved through the compiler to their declaration. `analyze_change` reports fields that were renamed, removed, changed in type or made optional, together with the unchanged files that still use the old name. Concern `field-consumers`.
- **Async semantics of a change (TypeScript/JavaScript).** For each `await` and async function, the analysis compares head with base. It reports:
  - an `await` removed so the promise floats;
  - `return await` removed inside `try`, so a rejection escapes the `catch`;
  - an `await` that left a `try`;
  - an `await` replaced by a `.then` chain;
  - an awaited loop that became an async `forEach` or `map` callback (sequential → concurrent);
  - a function that became async or stopped being async, with how its callers consume the result.

  Each item is classified as `behavioural-change`, `possible-change` or `likely-equivalent`, with assumptions and unknowns. Concern `async-behaviour`.
- **Opt-in Pyright and rust-analyzer second opinion**, scoped to the change, with provenance, conflicts shown rather than settled, a bounded number of queries, a cache, and a read-only guarantee for `Cargo.lock`. See `semantic-integration-plan.md`.
- **Tool descriptions and workflow.**
  - All 17 MCP tool descriptions say when to use the tool, what it answers and returns, what it leaves uncertain, and what to call next.
  - The Claude and Codex review protocols are rewritten as an 11-step workflow.
  - The tools stay optional.
- **Operations.**
  - Review state is merged on save under a lock, so concurrent writers do not lose hypotheses. State from another snapshot is moved aside, not merged.
  - Directories are 0700 and files 0600.
  - Old temporary and stale files are pruned.
  - Tests check concurrent indexing, cancelled refreshes, and that a full review leaves the repository unchanged.
- **LLM evaluation.** The evaluation now has a third case set of six cases with executable witnesses, and two new conditions:
  - `Ax`: baseline plus execution;
  - `Bp`: tools plus the written review protocol.

  It also records a per-call tool trace with a heuristic measure of whether each output was used. Results are in `eval/llm-review/results/2026-12-16/`.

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
- ~~Semantic resolution for Python and Rust through Pyright and rust-analyzer~~: implemented 2026-12-16 as an opt-in second opinion. Not done: measuring `references` against callers across a corpus, and hover types.
- ~~Track property reads~~: implemented 2026-12-16 for TypeScript/JavaScript. Python attribute and Rust field access are still syntactic only.
- Property tracking costs about 25% cold-index time and 40–50% peak memory on nest. The cost is checker work, not stored data (see verification-2026-12-16.md). Fix: resolve property accesses lazily, only for the fields a change touches.
- Tool adoption. On 2026-12-16 the model called CausalLoom once in 68 runs where the tools were optional (B, Bp), even with the written protocol in the prompt. When a call was required (Bt), the output pointed at nothing outside the diff. Improving the tools' content is the next step, not making them mandatory. Better descriptions alone did not change adoption: the descriptions were rewritten before these runs.
- Two defects in the third case set are not surfaced by any tool output: a contract option that an unchanged backend ignores, and a raw SQL string that still names a renamed column. Seeing them would need cross-implementation contract checks and string-embedded SQL analysis. Neither exists.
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
