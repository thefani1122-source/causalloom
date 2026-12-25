# Verification, 2026-12-25 (v0.6)

What was run, what came out, and what it does not show. Machine: 4 cores, 15 GB RAM, Node 22.

## 1. Direct callers against independent tools

For up to 400 functions and methods per repository with at least two call sites, the callers CausalLoom marks as resolved were compared with an independent answer: the TypeScript compiler with the project's own configuration, Pyright, or rust-analyzer. "grep" is a search for `name(` that leaves out the definition.

### Repositories used while developing

| Repository | Recall v0.5 | Precision v0.6 | Recall v0.6 |
|---|---|---|---|
| nest (TypeScript) | 0.99 | 0.96 (a) | 0.99 |
| hono (TypeScript) | not kept | 1.00 | 1.00 |
| requests (Python) | 0.55 | 1.00 | 0.98 |
| flask (Python) | 0.45 | 0.66 (b) | 0.97 |
| ripgrep (Rust) | 0.34 (c) | 1.00 | 0.99 |

- (a) 125 of the 126 extra edges are on three functions, called from spec files, which the compiler run did not report; the ones opened were correct (`fastifyAdapter.close()`), the rest were not checked. With an earlier random sample the figure was 0.985.
- (b) Pyright gives no type for pytest fixtures. A run-time trace of Flask's own test suite confirmed 395 of 403 extra edges; 7 were never executed, 1 was something else.
- (c) Measured without calls inside macros, so not exactly comparable.

### First contact with new repositories

The figures above come from repositories the engine was tuned on. Four others were then tried, and the result was worse:

| Repository | Recall at first contact | After fixes |
|---|---|---|
| vuejs/core (TypeScript) | 0.46 | 1.00 |
| click (Python) | 0.94 | 0.99 |
| starlette (Python) | 0.78 | 0.93 |
| bat (Rust) | 0.86 | 0.95 |

Causes: a ten-line `.d.ts` that hid a whole package, crate names missed in `Cargo.toml`, and gaps in Python inference. After fixing those, a third group was tried once. **These are the figures to expect on a repository the engine has not seen:**

| Repository | Precision | Recall | grep precision | grep recall |
|---|---|---|---|---|
| trpc (TypeScript) | 1.00 | 0.95 | 0.49 | 0.99 |
| httpx (Python) | 1.00 | 0.77 | 0.27 | 1.00 |
| jinja (Python) | 0.70 (d) | 0.97 | 0.60 | 1.00 |
| fd (Rust) | 0.98 | 0.94 | 0.25 | 0.95 |

(d) All 808 extra edges are in test files, at calls where Pyright gives no answer; 787 are in tests that take the `env` fixture. Pyright contradicts none.

httpx rose to 0.98 after further fixes (`__enter__(self: T) -> T`, names rebound from themselves). It is no longer an unseen repository.

grep misses almost nothing, but on common names most of its hits are wrong. CausalLoom is the reverse, and lists what it could not resolve.

**Callers within three levels** (non-test code, tool alone, recall): nest 0.98, vue 1.00, trpc 1.00, hono 0.94, starlette 0.95, click 0.94, requests 0.92, httpx 0.91, flask 0.84, jinja 0.83. In v0.5: nest 0.90, hono 0.85, requests 0.56, flask 0.30.

## 2. A model with and without the tools

One Claude Code model, headless, read-only, with Read, Grep, Glob and grep/sed through the shell. In the second condition the four tools were also available. The prompt did not mention them. Each question asked for every direct call site of a symbol, or for every function that reaches it within three calls. Answers were scored against the independent tools of section 1. A missing path prefix was forgiven in both conditions. One run per question and condition.

| | Runs | F1 | Tokens | Cost | Tool calls |
|---|---|---|---|---|---|
| **Unseen repositories** (trpc, httpx, jinja), without | 13 | 0.998 | 51,831 | $0.071 | 4.3 |
| with, build of the first contact | 13 | 0.998 | 34,728 | $0.038 | 2.6 |
| with, final build | 13 | 0.998 | 32,868 | $0.038 | 2.5 |
| of these, three levels, without | 8 | 0.997 | 71,664 | $0.101 | 6.3 |
| of these, three levels, with (final) | 8 | 0.997 | 39,140 | $0.050 | 2.5 |
| of these, direct callers, without | 5 | 1.000 | 20,100 | $0.023 | 1.2 |
| of these, direct callers, with (final) | 5 | 1.000 | 22,833 | $0.020 | 2.4 |
| **Development repositories** (nest, hono, flask), without | 19 | 0.949 | 73,487 | $0.092 | 5.1 |
| with | 19 | 0.986 | 32,251 | $0.052 | 2.2 |

Without a hint the model used the tools in all 32 questions (45 of 45 runs). With the 17 tools of v0.5 it did in 1 of 19, and used 77% more tokens than without them.

**A smaller model, unseen repositories, 13 questions:** without the tools F1 0.993 and 109,106 tokens. With the first build F1 0.941 and 34,405 tokens: worse. Twice it trusted an incomplete answer. One `trace` missed a level and did not say it could be incomplete. Since then the gaps are fixed and `trace` names the callers above which it may be short. The final build gave F1 0.997 and 33,345 tokens; two of the three repositories had been used for those fixes.

**Six open questions** ("Explain what … does and which public methods depend on it", "How does … end up at …"), unseen repositories: mean cost $0.065 without, $0.054 with; 43,308 and 38,627 tokens; one of the six cost more with the tools. In a separate try with the installed plugin, "If I change what `isDataStream` returns, what else could behave differently?" cost $0.19, against $0.09 and $0.10 without the tools. **Nobody graded these answers.**

## 3. Size and speed

| | v0.5 | v0.6 |
|---|---|---|
| Tools offered by default | 17 | 4 |
| Tool definitions | 20,286 characters | 3,741 characters |
| nest, first answer without a cache | 15.4 s | 12.5 s |
| nest, first answer after a restart, with the disk cache | not measured | 2.1 s |
| nest, `trace` three levels, later | | 0.15 s |
| nest, peak memory, first index | about 850 MB | 806 MB |
| flask, first answer without a cache / later | | 0.6 s / 0.02 s |

The two versions were timed with different scripts, so read small differences as none.

## 4. Installation

Installed from a local marketplace into an empty Claude Code configuration: 8.9 MB, no dependencies, server connected, tools used by the model. An earlier build passed manifest validation and installation and still failed at start, because the bundle looked for a `package.json` that an installed plugin does not have. `test/plugin.test.mjs` now runs a copy of the plugin folder by itself.

## 5. What this does not show

- That a model finds more bugs or writes better changes. Not tested.
- Anything about other agents' models, or about repositories much larger than NestJS.
- Statistical certainty: one run per question, 32 questions, six repositories.
- The symbols and the enclosing function of each call site come from CausalLoom's own index in both the questions and the scoring; the call targets do not.
