# Pyright and rust-analyzer: integration plan and status

Status, 2026-12-16. The Tree-sitter adapters for Python and Rust are still **syntactic**: their call edges are `heuristic-inference`, and nothing below upgrades them. What changed since 2026-12-15 is that steps 1–8 of the plan are now implemented as an **opt-in, change-scoped second opinion** (`src/semantic/lsp-service.mjs`). See "Implemented" below for exactly what it does and what it does not do.

The measurement that motivated the plan is still `eval/semantic-crosscheck.mjs`, built on the read-only LSP client in `src/languages/lsp-client.mjs`. For each call site CausalLoom extracted, it asks Pyright or rust-analyzer for the definition, maps the answer back to a CausalLoom symbol and compares the two.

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

## Implemented (2026-12-16)

Off unless `CAUSALLOOM_SEMANTIC=python`, `rust` or `all` is set; the engine also takes a `semantic` option.

- **Scope.** The queries cover only the change:
  - call sites inside changed Python/Rust symbols;
  - call sites that reach those symbols (including name-only matches);
  - `textDocument/references` for each changed symbol;
  - diagnostics the server publishes on changed lines.

  The query budget is 400 per run by default; when it is hit, the result says so in `unknowns`. Each request times out after 30 s and startup after 300 s.
- **Outcomes per call site.**
  - `agree`.
  - `conflict`: both name a project symbol, but different ones; both targets are shown and neither is preferred.
  - `gain`: the server names a project symbol where CausalLoom had none.
  - `server-external`.
  - `server-none`.

  A server answer is `static-derived`, with provenance: server, version, configuration hash and environment fingerprint. Heuristic edges in the index are never changed.
- **Where it appears.**
  - `investigate` with concern `semantic-resolution`.
  - `repository_overview.semanticServers`: the state of each server.
  - `analyze_change.behaviourSignals.semantic`, when Python or Rust symbols changed.
- **Environment.**
  - Pyright uses `CAUSALLOOM_PYTHON`, or else `python3` on PATH, and records which. CausalLoom never creates or populates an environment. An unused `.venv/` is reported.
  - rust-analyzer runs with build scripts, proc macros and `cargo check` disabled, so no repository code is executed. Derive and macro output is therefore unresolved, and the result says so.
- **The repository stays read-only.** rust-analyzer 1.89.0 (2025-08-04) lets `cargo metadata` create `Cargo.lock` in a repository that has none; this was reproduced in CI and locally. Bisected on the toolchains: 1.90.0 (2025-09-14), 1.91.0, 1.93.0 and 1.97.0 do not. They pass `--lockfile-path` with a channel override.
  - CausalLoom refuses to start a rust-analyzer older than 2025-09-14 unless `CAUSALLOOM_RUST_ANALYZER_UNVERIFIED=1` is set.
  - Whatever the version, it compares the state of every `Cargo.lock` before and after a run. If it changed, the change is reported as an environment issue: CausalLoom does not undo it, and the server is stopped for the session.
- **Cache.** Answers are stored on disk per snapshot, under the existing cache directory, with mode 0600 and at most 16 files. The key includes the server version, configuration hash and environment fingerprint, and a fingerprint change discards the cache, which the result reports. The configuration files (`pyproject.toml`, `Cargo.lock`, …) are read from disk via `git ls-files`, because they are not part of the indexed snapshot.
- **Lifecycle.**
  - Servers start lazily: one per language per engine.
  - A server that exits during a run is restarted once; a second exit makes it unavailable, and the review continues without it.
  - Servers stop after 120 s idle, or on `engine.close()`, which the MCP server calls on exit.
- **Tests.**
  - `test/semantic-service.test.mjs` runs a fake LSP server in CI.
  - Real Pyright 1.1.414 and rust-analyzer 1.97.0 run in the optional `semantic-servers` CI job. That job also installs rust-analyzer 1.89.0 to test the refusal and the lockfile detection.
  - With `CAUSALLOOM_REQUIRE_SEMANTIC_SERVERS=1`, a missing server fails the run instead of skipping it. CI run 49719890652 executed 8 tests: 8 passed, 0 skipped.

### Results on real repositories, change-scoped (2026-12-16)

| | flask, `HEAD~30..HEAD`, 40 targets | ripgrep, change-scoped |
|---|---|---|
| agree | 58 | 21 |
| conflict | 0 | 0 |
| gain (server names a project symbol, CausalLoom had none) | 16 | 31 |
| server points outside the snapshot | 87 | 72 |
| repository unchanged after the run (`git status`) | yes | yes (no `Cargo.lock` created) |

On flask, 35 imports remained unresolved because Werkzeug and the other dependencies are not installed in the interpreter that was used. The service reports this as an incomplete environment; it is not a CausalLoom result. The second ripgrep run hit the cache and took 23 ms.

The cross-check below was re-run on 2026-12-16 with the same pinned commits and gave the same numbers: flask agree 390 / disagree 0 / gain 215; ripgrep agree 470 / disagree 0 / gain 539.

## Plan (as written 2026-12-15; steps 1–8 are implemented as described above)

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

- No Python or Rust type inference in CausalLoom itself. The server's answer is shown next to CausalLoom's; it is not merged into the index.
- Agreement of `references` with CausalLoom's callers is reported per run, but has not been measured across a corpus the way definitions have.
- Hover types are not used.
- Diagnostics are passed through with their rule id. Whether they help a reviewer has not been measured.
- No result for repositories other than flask and ripgrep.
- The servers are not part of the default test job. The `semantic-servers` CI job is optional (`continue-on-error`), and when it skips, that is not counted as coverage.
