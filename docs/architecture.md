# Architecture (v0.5)

CausalLoom is a read-only code-intelligence engine for LLM-assisted code review.
It provides evidence. It does not decide. It has no pass/fail output, no
approval or gate, and no "quality score". The reviewing model (Claude Code,
Codex or any MCP client) reads the evidence, checks it against the source, runs
code when it can, and draws its own conclusions.

```
                ┌──────────────────────── src/mcp-server.mjs (stdio MCP, legacy 6 tools + 11 engine tools)
                │                         src/cli.mjs / src/cli-intel.mjs (same tool layer)
                ▼
   src/mcp/intel-tools.mjs  ── argument validation, pagination, handles, response cap, review coverage, hypotheses
                │
   src/engine.mjs  ── one Engine per repository: snapshot → index → change sets → impact / packets / investigations
     │         │          │                     │                    │
     │   src/snapshot.mjs │          src/change/*.mjs      src/context/packets.mjs
     │   (file list,      │          (git revisions,       src/investigate/concerns.mjs
     │    roles, Git,     │           diff → symbols,      src/analyzer.mjs (legacy source-to-effect
     │    stat reuse)     │           units, impact)         taint analysis, TS/JS, scoped on demand)
     │                    │
   src/intel/code-index.mjs  ── symbols, call/import/heritage edges, relation queries
   src/intel/fingerprint.mjs ── dependency-aware fingerprints (SCC condensation)
   src/intel/cache.mjs       ── content-addressed facts cache outside the repository
     │
   src/languages/  ── adapter contract, registry
      typescript.mjs (+ ts-resolution.mjs)  TypeScript Compiler API: semantic
      python.mjs, rust.mjs (+ treesitter.mjs)  Tree-sitter: syntactic, heuristic cross-file binding
```

The legacy v0.4 pipeline (`analyzeFiles`, causal graph, source-to-effect
findings, `review` CLI, the six original MCP tools) is unchanged and still
tested. The engine reuses it for the `data-flow` investigation and the
`investigation` context depth, scoped to a bounded neighbourhood (see
"Source-to-effect analysis at scale" below).

## Snapshots

`takeSnapshot(root)` lists files with `git ls-files` (falling back to a bounded
walk that does not follow symlinks), classifies each file (language, role:
source / test / config / dependency-manifest / generated / docs, package), reads
the indexed languages and manifests, and computes a content-based snapshot id.
Limits: 50,000 listed files, 25,000 read files, 1.5 MB per file, 160 MB total.
Every omission is recorded (`omitted.tooLarge`, `symlinks`, `beyondFileLimit`)
and reported by `repository_overview`.

A refresh passes the previous snapshot; files whose size, mtime, ctime and
inode are unchanged reuse their content and hash without being read.

Committed revisions are read through `git cat-file --batch` (`snapshotAtRevision`),
never by checking out, so the working tree is not touched. An engine keeps at most
`maxRevisionIndexes` revision indexes (default 2, the base and head of one PR) and
the 8 most recent change sets in memory; on a 2,400-file TypeScript repository one
index costs over 1 GB. A dropped change set's id returns an error asking for a new
`analyze_change`.

## Language adapters

Every adapter implements one contract (`src/languages/contract.mjs`):

- `capabilities`: for each of symbols, imports, call-sites, call-resolution,
  references, type-hierarchy, dynamic-dispatch, type-resolution, data-flow and
  control-flow, a level: `semantic` (compiler/type checker), `syntactic` (exact
  syntax tree), `heuristic` (bindings, conventions, patterns) or `none`.
- `limitations`: plain statements of what the adapter cannot establish.
- `extractFile(path, content)`: per-file facts (symbols, imports, call sites,
  heritage), cacheable and independent of other files.
- `resolveAll(localFacts, context)`: cross-file resolution, which assigns every
  import and call a resolution state, a method name and an evidence class.

| | TypeScript / JavaScript | Python | Rust |
|---|---|---|---|
| Parser | TypeScript Compiler API (Program + TypeChecker) | Tree-sitter (WASM) | Tree-sitter (WASM) |
| Symbols, imports, call sites | semantic | syntactic | syntactic |
| Call resolution | semantic (checker symbol of the callee) | heuristic: module tables, import bindings, `self`/`cls`/`super`, class attributes | heuristic: crate/module tree from `mod` declarations, `use` bindings (incl. re-exports, globs), `Self`/`self`, trait default methods |
| References | semantic (checker, over files that can see the declaration) | heuristic (identifier match) | heuristic (identifier match) |
| Type hierarchy | semantic | heuristic (base class names through bindings) | heuristic (`impl Trait for Type`) |
| Source-to-effect data flow | semantic (legacy taint engine) | none | none |

Tree-sitter is used only as a parser. Python and Rust relationships are labelled
`heuristic-inference` everywhere they appear, because they are established by
names and bindings, not by types. Calls on values whose type would be needed
(`obj.method()` in Python, `value.method()` in Rust) stay `unresolved`; they
are not matched by name. Name-only matches are reported separately, as
`nameOnly`, and are never treated as call evidence.

The tree-sitter grammars are optional dependencies. If they are missing, the
registry reports those adapters as unavailable, with the reason, and their files
appear under "files not analyzed". They are never silently skipped.

**Why not more languages?** A language is added only with an adapter that can
honestly fill the contract. Go and Java would follow the same Tree-sitter
pattern. Semantic resolution for Python and Rust would need pyright or
rust-analyzer as external processes. That is a heavier dependency than this
release takes on.

## Resolution states and evidence classes

Every edge carries a resolution:

- `resolved`: one project target, established by the stated method.
- `possible`: a dispatch target through an interface, abstract member or trait.
- `ambiguous`: several targets.
- `external`: library or runtime.
- `unresolved`: dynamic, or beyond the adapter.

Every claim the engine returns carries one evidence class. Classes are never
merged into a single score:

| class | produced by | meaning |
|---|---|---|
| `observed-source-fact` | engine | the syntax exists at the cited span |
| `static-derived` | engine | established by the compiler/type checker or exact import resolution |
| `heuristic-inference` | engine | names, conventions, syntactic bindings, patterns |
| `llm-hypothesis` | reviewer (via `record_hypothesis`) | never produced by the engine |
| `runtime-verified` | reviewer (via `record_hypothesis`) | the engine executes nothing; this is the reviewer's report |

A derived claim takes the weakest class of its inputs. For example, a retry-loop
observation combines exact syntax with a name-pattern effect classification, so
it is `heuristic-inference`. A transitive caller chain is only as certain as its
weakest edge.

## Code index

`CodeIndex.build(snapshot, { previous, cache })` does three things:

1. Groups files by adapter. For each file it computes a fingerprint over the
   file's content, the adapter version and the fingerprints of what it imports.
   Fingerprints use a Merkle hash over the Tarjan SCC condensation of the import
   graph, so cycles are handled.
2. Takes each file's facts from the previous in-memory index (same fingerprint),
   then from the disk cache, and extracts the rest. An `AbortSignal` is checked
   between files.
3. Runs `resolveAll` and builds the relation maps: `callsIn`, `callsOut`,
   `importers`, `implementations`, `overrides`, `subtypes`, `supertypes`, and
   unresolved calls by member name.

Symbol ids are `sha256(language, file, qualifiedName, kind, ordinal)`. They do
not depend on offsets, so they survive edits above a declaration. They are the
handles every tool takes.

**Cache.** Gzip-compressed JSON per fingerprint is stored in
`CAUSALLOOM_CACHE_DIR` or `~/.cache/causalloom`, never inside the repository.
Writes go to a temporary file and are then renamed (atomic). A corrupt or
truncated entry is treated as a miss and overwritten. An interrupted build
therefore leaves only complete entries, and the next build reuses them. The
cache key includes the adapter id and version, so an adapter upgrade
invalidates old facts instead of misreading them.

**Monorepos.** Packages are discovered from manifests (`package.json`
workspaces, `pyproject.toml`, `Cargo.toml`). TypeScript resolution honours
`tsconfig` `paths`/`baseUrl`/`extends`, Node16 `.js`→`.ts` specifiers and
workspace package names.

## Change analysis

`analyzeChange` (src/change/changeset.mjs) takes a base and a head. The head may
be the working tree. By default it compares against `merge-base(base, head)`,
as a pull request does. It produces:

- **files**: status, category, hunks, lines, rename source.
- **symbols**: each is `added`, `removed`, `modified`, `interface-changed`
  (signature, parameters, exported-ness, visibility), `formatting-only`,
  `moved` or `moved-and-changed`, with old and new summaries. Both sides are
  mapped onto adapter symbols by stable id and name.
- **API surface**: exported symbols, plus `packagePublic` when the symbol is
  reachable from a package entry point through the re-export closure.
- **dependencies**: added, removed and version changes in manifests.
- **review units**: connected components of the changed files' import graph,
  split by package, directory and size, with import links between units.

`computeImpact` (src/change/impact.mjs) bounds every traversal (depth ≤ 6,
default 3; node limit 400) and reports truncation. From the changed symbols it
follows:

- direct and transitive callers, with the weakest resolution along each chain;
- importers of the changed name;
- implementations and subtypes of a changed type, and supertype contracts of a
  changed override;
- tests reached by calls or by direct import;
- heuristic entry points (framework decorators, `main`, package public API);
- references that remain to removed symbols (named imports, and unresolved calls
  with the same name, labelled heuristic).

## Large-PR workflow

The seven stages from the design brief map onto tools as follows.

1. **Baseline**: `repository_overview` reports snapshot identity, adapters and
   their limits, and resolution statistics.
2. **Change set**: `analyze_change` returns a compact summary (units, top
   symbols per unit, dependencies, a suggested reading order) and a handle (`c1`).
3. **Impact map**: `change_impact` covers a unit, a list of symbols, or the
   whole change.
4. **Decomposition**: review units, paginated through `list_changes`.
5. **Adaptive context**: `get_context` at depth
   - `symbol`: source and diff;
   - `direct`: adds call sites, callees and type contracts;
   - `impact`: adds tests and transitive impact;
   - `investigation`: adds source-to-effect candidates and effect sites;
   - `architecture`: adds module structure.

   Every packet has an approximate character budget. What does not fit is listed in
   `omitted`, each item with the call that expands it. What could not be
   established is listed in `unknowns`. Both lists count against the budget:
   at most 30 omissions and 12 unknowns are listed, and the rest are counted
   in `notListed`.
6. **Focused investigation**: `investigate` with one of `test-coverage`,
   `api-compatibility`, `error-handling`, `side-effects`, `idempotency`,
   `concurrency`, `data-flow`. It returns labelled evidence, open questions and
   `notDetermined`. The `verdict` field always says there is none. Every evidence
   item has a `kind`: `observation` (syntax or source text at the cited lines),
   `relation` (compiler- or binding-derived), `pattern` (a name or text match whose
   meaning is a guess) or `risk` (an inferred possibility of a bug). A risk is
   never labelled observed; it lists `assumes` (what was not established) and
   `wouldRefute`. For example, the concurrency concern reports the read, await and
   write of `this.balance` as an observation and the possible lost update as a
   separate risk that assumes concurrent invocation.
7. **Coverage and uncertainty**: `review_coverage` reports which units and
   symbols the session has expanded, the unexamined symbols ordered by
   attention signals, recorded hypotheses by status, unresolved calls in the
   changed code, files not analyzed, and syntactic-only languages.

Hypotheses (`record_hypothesis`) take one of these statuses: `candidate`,
`supported-by-static-evidence`, `reproduced`, `disproven` or `inconclusive`.
The server enforces only the consistency of the record:

- `reproduced` requires a `runtime-verified` item;
- `supported-by-static-evidence` requires an observed or static item with a reference;
- `disproven` and `inconclusive` require some evidence.

It never judges the claim itself.

## MCP surface

- Seventeen tools: the six legacy v0.4 tools and eleven engine tools. All are
  read-only.
- Arguments are validated against the published JSON schema subset, and unknown
  arguments are rejected.
- Paths must be repository-relative and free of traversal.
- Lists are paginated with `limit`/`offset`/`nextOffset`.
- Every engine response is capped at 150,000 characters. Over the cap, the
  server returns a `response-too-large` error with a hint instead of truncating
  silently.
- Engine tools return compact JSON.
- `notifications/cancelled` is handled outside the sequential request queue.
  A running request is aborted. A request still waiting in the queue is dropped
  before it starts. In both cases no response is sent.
- Both protocol generations are supported: 2026-07-28 stateless (`server/discover`,
  per-request `_meta`) and legacy `initialize`.

Handles: symbol ids (`s:…`), change sets (`c1…`), review units (`u1…`) and
hypotheses (`h1…`).

**Change set lifetime.** A change set whose head is the working tree becomes
stale when the working tree changes. Using it then returns an error that asks
for a new `analyze_change`, rather than answering about code that no longer
exists. Change sets with a committed head stay valid.

## Source-to-effect analysis at scale

The legacy taint engine analyzes the whole program. On NestJS (≈1,700 TS files)
it took 688.7 s and about 1 GB RSS, measured in this session. That is
unusable inside an interactive review. The engine therefore runs it on a scoped
neighbourhood:

- the target files;
- the files of their callers, up to 3 levels deep;
- the files those import directly;
- at most 160 files.

The result reports the scope and whether it was truncated. The trade-off is
deliberate: flows that leave the neighbourhood are not seen, and the
`data-flow` investigation says so in `notDetermined`.

## Design decisions and trade-offs

- **Kept the legacy engine and its tools.** They hold the field-sensitive
  provenance and guard modelling. Replacing them would have lost tested
  behaviour. The new engine sits beside them and reuses them where needed.
- **One process, no services.** The engine is a library used by the CLI and the
  MCP server. The cache is plain files. There is no database, daemon or
  embedding store.
- **No embeddings.** Every relationship comes from compiler facts, syntax or
  stated bindings, and each is labelled. Retrieval is structural. Where
  structure does not exist, grep is the honest complement; the retrieval
  benchmark measures the two side by side.
- **Tree-sitter only for syntax.** Cross-file resolution for Python and Rust is
  binding-based and labelled heuristic. Type-dependent calls stay unresolved.
- **Base side of a diff is extracted syntactically.** Base revisions are
  extracted without the type checker, which is enough to classify symbol
  changes. Impact is computed on the head index, which is semantic for TS.
- **Bounded everything.** Traversal depth and node limits, packet budgets,
  page sizes and the response cap all apply. Truncation is reported, never
  silent. `change_impact` lists at most `limit` targets (widest reach first,
  total in `targetsSummary`). Listings clip signatures longer than 400
  characters, because a type's signature includes its body.
- **Review state persists, bound to an exact identity.** Change sets live in
  memory. Hypotheses and coverage are also written, atomically, next to the facts
  cache (`review-state/v1/<repo>/`, `src/review-state.mjs`). A change set's state
  is keyed by its effective base commit and head, and records the head snapshot
  id. After a restart, `analyze_change` restores it only when all three match
  (`reviewState.status: restored`). State for a different working-tree snapshot
  is reported as `stale`, kept aside as `*.stale-*.json` and not applied.
  Hypotheses recorded without a change set are restored only onto the identical
  working-tree snapshot. Unreadable files are reported as `unreadable` and
  ignored. Two processes writing the same file: the last writer wins.
