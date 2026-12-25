---
name: code-graph
description: Use CausalLoom's code graph to answer structural questions about a TypeScript, JavaScript, Python or Rust repository - who calls or uses a function, what is affected by changing, renaming or removing it, how one function reaches another, what a class or function does, and where something is implemented. Use it before repeated grep-and-read rounds.
---

# Code graph

Pick the tool by the question. One call usually answers it.

| Question | Call |
|---|---|
| Who calls X? Is X used? | `trace {symbol: "X"}` |
| What breaks if X changes? | `trace {symbol: "X", depth: 3}` |
| What does X do and depend on? | `explain {symbol: "X"}` |
| What does X run, all the way down? | `trace {symbol: "X", direction: "callees", depth: 3}` |
| How does A end up calling B? | `trace {symbol: "A", to: "B"}` |
| Where is the code for …? | `outline {query: "words you know"}` |
| What is in this repository, folder or file? | `outline {}` or `outline {path: "src/core"}` |
| What did this branch change, what does it affect? | `changes {}` |

Name symbols as `Class.method`, `function`, `path/file.ts:name` or `path/file.ts:42`. If a name fits several symbols, the answer lists them with their files; ask again with one of those.

## Reading the answers

- `:12,:40` are line numbers in the file named above them. `L2` is the distance from the symbol. `→ Y` says the caller gets there through Y.
- `?` marks a call through an interface or base method: which implementation runs depends on the object.
- "Not resolved: N other calls" are same-named calls on values of unknown type. Look at those lines if they matter; everything else is already resolved, so a second search by name adds nothing.
- "L2 and deeper may be incomplete" names callers that themselves have unresolved calls. Trace or search those names if the list has to be complete.
- "Passed as a value" lists callbacks and registrations: the function runs, but from somewhere else.

## When to use text search instead

Strings, comments, configuration, log messages, SQL, templates, and languages other than the four above. Calls made through `eval`, reflection or generated code are not in the graph.

Without MCP, the same answers come from the command line: `causalloom trace X --depth 3`, `causalloom symbol X`, `causalloom outline`, `causalloom changes`.
