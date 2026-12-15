# Pyright and rust-analyzer: integration plan

Status, 2026-12-15. Python and Rust in CausalLoom are **syntactic**. The Tree-sitter adapters extract exact symbols, call sites and imports. Calls are resolved only through visible bindings (imports, module items, `self`/`cls`/`super`, `Self::`), and every such edge is labelled `heuristic-inference`. Nothing in this document changes that claim.

What exists now is a measurement: `eval/semantic-crosscheck.mjs`, built on a minimal read-only LSP client (`src/languages/lsp-client.mjs`). It asks Pyright or rust-analyzer for the definition at each call site CausalLoom extracted, maps the answer back to a CausalLoom symbol, and compares. Its results are not written into the index, and no edge is upgraded. `test/semantic-crosscheck.test.mjs` checks it on two small fixtures. Each test is skipped, with the reason, when its server is not installed.

## Measured agreement

Both runs were executed in this environment on 2026-12-15.

| | flask (49943b5a) | ripgrep (3e85c6c) |
|---|---|---|
| server | Pyright 1.1.414 (`pyright-langserver --stdio`) | rust-analyzer 1.97.0 |
| call sites extracted / checked | 3961 / 1981 (every 2nd) | 18047 / 2579 (every 7th) |
| server ready / all queries | 0.25 s / 15.5 s | 6.8 s / 23.1 s |
| **agree** (same project symbol) | 390 | 470 |
| **disagree** | 0 | 0 |
| CausalLoom resolved, server returned nothing | 0 | 1 |
| **server names a project symbol, CausalLoom has none** | 215 | 539 |
| server points outside the snapshot, CausalLoom has none | 224 | 686 |
| both say external | 495 | 659 |
| CausalLoom says external, server names a project symbol | 0 | 5 |
| neither resolves | 607 | 19 |
| server points at a non-symbol (variable, parameter, derive or macro output) | 20 | 199 |
| callee name not locatable (e.g. `f(x)(y)`) | 30 | 1 |

What this shows:

- **No disagreements.** Where both resolve a call into the project, they name the same symbol: 390 of 390 on flask, 470 of 470 on ripgrep. CausalLoom's syntactic edges are precise on these two repositories. Its recall is limited.
- **The gap is calls on values whose type needs inference.** Almost all gains come from calls CausalLoom labels `python-no-visible-binding` (214 of 215) or `rust-no-visible-binding` (534 of 539). Examples: `app.route(...)`, `bp.get(...)`, `self.command_builder.async_stderr(...)`, `DecompressionReaderBuilder::new().build()`. A semantic server would roughly double the resolved project edges on these samples: flask from 390 to 605, ripgrep from 471 to 1010.
- **CausalLoom is wrong in 5 ripgrep cases**, all trait dispatch. One example: `io::Error::from(x)` is labelled external because `io` is std, but the call dispatches to a project `impl From<...> for io::Error`.
- **Limits of the measurement.**
  - Sampled call sites only.
  - Flask's dependencies (Werkzeug, Jinja, Click) are not installed in the Python environment Pyright used. That is why "neither" is large and dependency calls are not resolved.
  - rust-analyzer ran with build scripts and proc macros disabled, so no repository code was executed. Derive- and macro-generated items therefore show up as "non-symbol" or unresolved.
  - Agreement on two repositories does not establish agreement elsewhere.

## Plan

Each step is opt-in and keeps the evidence model intact. A semantic edge is labelled `static-derived` with provenance: server, version, configuration and environment fingerprint. Heuristic edges are kept alongside, never overwritten.

1. **Semantic resolution pass, scoped to the change.** On `analyze_change`, for call sites in changed symbols and in their direct callers whose CausalLoom resolution is unresolved, possible or ambiguous, query `textDocument/definition`. Add the answer as a second resolution (`method: 'pyright-definition'` or `'rust-analyzer-definition'`, evidence `static-derived`). A whole-repository pass stays out of scope: it is bounded by the change, with a per-request timeout of 30 s and a cap on queries (start at 2,000) that is reported when hit.
2. **Conflicts are shown, not settled.** When the server names a different project symbol than CausalLoom, the edge gets `resolution: 'conflict'` with both targets. None occurred in the measurements above, so this is a safeguard, not an expected case.
3. **Callers via `textDocument/references`** for changed symbols, compared with CausalLoom's `callers`. This is not measured yet; measure it with the same cross-check method before using it.
4. **Checker diagnostics as observed facts.** For example, Pyright's `reportOptionalSubscript` on a changed line would have flagged the `py-optional-return-dereferenced` case directly. Diagnostics on changed lines would be reported as `static-derived` items in investigations, with the rule id. This is not implemented, and needs the same environment care as step 5.
5. **Environment, explicit and recorded.**
   - **Pyright** resolves dependencies only from a configured interpreter or virtualenv. CausalLoom will not create or populate one. It uses the one named by the user (`python.pythonPath`, `venvPath`) or none, and records which.
   - **rust-analyzer** needs `cargo metadata`, which may download the registry index. Build scripts and proc macros execute repository code, so they stay **off by default** (rule 10: read-only analysis). The consequence, unresolved derive and macro output, is reported.
6. **Cache and invalidation.** Key results by snapshot id, server version, configuration hash and environment fingerprint (interpreter path plus a hash of installed distributions; or `Cargo.lock` plus the toolchain). A file's results are invalidated when any file in its import closure changes; CausalLoom already has the import graph. Store under the existing facts cache with the same atomic writes.
7. **Process lifecycle.** One server per engine, started lazily, restarted once on crash, stopped when idle. A crashed or slow server makes the pass report `semantic: unavailable (reason)`; it never blocks review.
8. **Capability reporting.** The adapters stay `call-resolution: heuristic`. When the pass is enabled, the index reports `semantic-call-resolution: available (server, version)`, and each edge carries its own evidence class. Python dynamic features (getattr, monkey patching, decorators that replace functions) remain unresolved even with Pyright, and are reported as such.
9. **Regression measurement.** Re-run the cross-check on pinned flask and ripgrep commits when the pass changes; disagreements must stay at 0 or be explained. The servers are not installed in CI, so this is a manual benchmark, and the fixture tests skip there.

## Not claimed

- No Python or Rust type inference in CausalLoom itself.
- No use of server results in any CausalLoom output today.
- No measurement yet of `references`, hover types or diagnostics.
- No result for repositories other than the two above.
