---
description: Review a pull request or branch with CausalLoom's change analysis, impact and context tools; read-only
argument-hint: [base branch, default origin/main] [focus, optional]
---

These steps use the review tools: start the server with `--tools=all`. With the default four tools, use `changes` and `trace` instead.

Base and focus: $ARGUMENTS

You are the reviewer and you decide. CausalLoom supplies evidence about the change. It does not approve, reject or gate anything, and an empty result from it never means the change is correct. Use the steps below when they help. Skip a step that adds nothing for this change, and say so if it matters.

1. **Overview.** Call `repository_overview` once. Note which languages have compiler-backed relations (TypeScript/JavaScript) and which are syntactic only (Python, Rust: heuristic call relations, type-dependent calls unresolved). Check `semanticServers` to see whether Pyright or rust-analyzer can be asked.

2. **Analyze the change.** Call `analyze_change` with the base from the arguments (default `origin/main`). Omit `head` to review the working tree, or pass `HEAD`. Read the review units, API-surface and dependency changes, and `behaviourSignals`: fields renamed, removed or retyped with references left in unchanged files; async behaviour changes such as a removed `await`, `return await` dropped inside `try`, an `await` loop turned into `forEach`, or a function that became async; and semantic-server status for Python/Rust.

3. **Units and symbols.** Use `list_changes {unit}` (or `view: "files"`) to see what each unit contains. Start with units that change an interface, an exported signature or a field that other code reads.

4. **Bounded context.** For each source unit, call `get_context {unit, depth: "direct"}`. Use `depth: "impact"` when signatures, exported names, interfaces or shared behaviour changed. Keep `budgetChars` modest; `omitted` tells you what was left out and the call that expands it.

5. **Unchanged callers.** Call `change_impact {unit}` or `{symbolIds}` to find callers, implementations, importers, tests and entry points the diff did not touch, and any references left to removed symbols. The weakest resolution along a chain is the one that counts.

6. **Relevant investigations.** Choose `investigate` concerns by the kind of change, not all of them:
   - renamed, removed or retyped fields or properties → `field-consumers`
   - `await`, `async`, Promise or callback edits → `async-behaviour`
   - exported functions, types or interfaces → `api-compatibility`
   - Python or Rust code whose call resolution matters → `semantic-resolution` (needs `CAUSALLOOM_SEMANTIC` and an installed server; otherwise it says why not)
   - writes, retries, handlers → `idempotency`, `side-effects`, `concurrency`
   - changed `try`/`catch`/`throw` → `error-handling`
   - values crossing functions → `data-flow`
   - behaviour change without matching test changes → `test-coverage`

   Evidence kinds: `observation` is syntax at the cited lines; `relation` comes from the compiler, binding or a language server; `pattern` is a name match (a guess); `risk` is inferred, never observed — read its `assumes` and `wouldRefute`.

7. **Expand only what you need.** Follow `omitted` hints, `symbol_relations` for one relationship, or `find_symbols` for a name you saw. Do not pull everything.

8. **Read the source.** Confirm everything you rely on with `read_source`. A `heuristic-inference` or name-only relation must be checked in source. `unresolved` means the analysis does not know, not that there is no relation. A field reference marked `name-only` may belong to an unrelated type.

9. **Run tests if permitted.** If the user allows execution, run the relevant tests or a small script in a scratch location, never modifying the repository. CausalLoom never executes code itself.

10. **Hypotheses and coverage.** Record suspected defects with `record_hypothesis`. Mark one `reproduced` only after you ran something yourself, and record what you ran and saw as `runtime-verified` evidence. Mark a lead you rejected `disproven` with the reason; that is always allowed and blocks nothing. Before writing the review, call `review_coverage` and either examine the high-attention items you skipped or say that you did not examine them.

11. **Report, including what stays unresolved.** Report only defects you can support, each with file and line, trigger, expected vs actual behaviour, impact, and whether it was reproduced. List the uncertainty that remains: unresolved or dynamic calls in changed code, references matched by name only, languages without semantic resolution, files not analyzed, and anything you did not cover. Do not claim the change is correct or bug-free, and do not modify files.
