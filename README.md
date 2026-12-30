# CausalLoom

**A code graph that coding agents can ask instead of searching text.**

An agent that only has grep finds names, then opens files to work out which `create` or `send` it found, then repeats that for every level. CausalLoom has already resolved the calls: by type, across files, through closures, constructors, inheritance, re-exports, accessors and callbacks. One question gets one short answer, with file and line.

```text
> trace {symbol: "Client.send", depth: 3}

Client.send (method) httpx/_client.py:879
19 callers within 3 levels (L1: 2, L2: 10, L3: 7); plus 99 in 13 test files (tests: true lists them)

httpx/_client.py
  L1 Client.request :825
  L1 Client.stream :868
  L2 Client.get :1053 → Client.request
  …
Not resolved: 3 other calls to something named "send" on a value of unknown type: httpx/_auth.py:83, …
```

TypeScript and JavaScript go through the TypeScript compiler. Python, Rust, Go, Java, Kotlin, C#, PHP, Ruby, Swift, C and C++ go through Tree-sitter and type inference. It reads your code and never runs or changes it. Everything stays on your machine.

## Install

**Claude Code** (needs Node.js 20.19 or newer, nothing else):

```bash
claude plugin marketplace add thefani1122-source/causalloom
```

```bash
claude plugin install causalloom@causalloom
```

**Other agents.** Clone the repository, then print the configuration for yours, with the path filled in. No `npm install` is needed.

```bash
node plugin/dist/causalloom.mjs config codex
```

`config` knows `claude`, `codex`, `cursor`, `vscode`, `gemini`, `opencode`, and `json` for anything else that speaks MCP over stdio. See [integrations/README.md](./integrations/README.md).

**Command line**, for agents without MCP and for people: `outline`, `symbol`, `trace`, `review`, with the same answers.

```bash
node plugin/dist/causalloom.mjs trace Client.send --depth 3 --root ../httpx
```

## The five tools

| Tool | Question it answers |
|---|---|
| `trace` | Who calls this, up to 8 levels? Which of those does no test reach, and which routes and commands do they serve? What does it reach? How does A end up calling B? Before an edit, `without: "limit"` lists the calls that pass that parameter |
| `explain` | What is this function or class: source, callers, callees, hierarchy, tests, last commits, in one call. Also who reads an environment variable or a `table.column`, who sends and handles an event, who requests a route |
| `outline` | What is in this repository, folder or file? Where is the code for these words? |
| `unused` | What does nothing refer to? Code without any reference, exports only tests use, files nothing imports, and exports only their own file needs |
| `review` | A change with everything needed to judge it: whole functions, what was removed, the lines that call them, siblings left unchanged, and CHECK notes where it departs from the rest of the code |

Name symbols the way you would say them: `Class.method`, `path/file.ts:name`, `path/file.ts:42`. If a name fits several symbols, the answer lists them.

Answers separate what is known from what is not: `?` marks a call through an interface or base method, and calls that could not be resolved are listed as such. A caller list also names what it cannot hold: Vue and Svelte components that import the function, and computed imports that may load its file. `outline` ends with what is not in the index.

`unused` counts identifiers in code, never text in strings. Next.js and other file routes, commands, npm scripts, config files and tests are entries. A finding is marked as uncertain when its name is in a string, when a computed import may load its file, or when its initializer does something on load. Code used only from outside the repository looks unused.

## What is indexed

Files git tracks or would add. A folder called `build` or `dist` is skipped only if its content was written by a build. To decide yourself, put paths or patterns in `.causalloom.json`:

```json
{ "include": ["vendor/ours"], "exclude": ["src/legacy/", "**/*.gen.ts"] }
```

## Inside another program

No server process is needed. The answers come as text for a model and as data:

```js
import { createEngine } from 'causalloom';

const code = createEngine('/path/to/repository');
const { text, data } = await code.impact('src/orders.ts:placeOrder');
await code.withoutParameter('load', 'limit');
await code.unused({ path: 'src' });
await code.close();
```

Also `trace`, `explain`, `outline`, `review`, and `tools` with `call(name, args)` to hand the definitions to a model. `data` is filled by `trace`, `impact`, `withoutParameter`, `explain` (callers) and `unused`. It works with TypeScript 5.8 or 6; TypeScript 7 has no such API. The package is not on npm yet: `npm install github:thefani1122-source/causalloom`.

## Links that are not calls

Two pieces of code often meet through a name: a route and the page that requests it, a table and its queries, an event and its handlers. No call graph shows that, and it is where a change in one language breaks another. `explain`, `outline` of a file and `review` list these links:

| Link | Found in |
|---|---|
| HTTP route and the code that requests it | Express-style routers, Next.js, NestJS, FastAPI, Flask, Django, Spring, ASP.NET, Laravel, Go routers, actix and axum; requests in any language, with router prefixes and base URLs |
| Table, its migrations and its queries | SQL files, Prisma, SQLAlchemy, Django, TypeORM, Drizzle, JPA, Rails and Laravel migrations; SQL strings and query builders |
| Event or queue and its handlers | `emit`, `publish`, `dispatch` … against `on`, `subscribe`, `@KafkaListener` … |

`review` also reports what a change disconnects: a route that is gone but still requested, a dropped column still named in code, an event nobody sends any more, a variable missing from `.env.example`, files that history says change together, and changed lines the last test run did not execute, if the project wrote a coverage report (lcov, Cobertura or Go).

Constants are followed (`io.emit(EVENTS.DONE)`), and tests that only send a request to a route are listed with its handler.

If the frontend and the backend are two checkouts, name the other one: `causalloom mcp . --with=../frontend`, `--with ../frontend` on the command line, or `CAUSALLOOM_WITH=../frontend` in the environment of the plugin. Only its routes, requests, events and tables are read, not its call graph.

These links are text patterns, not types. A missing link proves nothing. In a small test they did not make a model find more bugs than text search did ([docs/verification-2026-12-27.md](./docs/verification-2026-12-27.md)); a renamed route is something it looks up anyway.

## Notes while the agent works (Claude Code)

An agent asks about a relationship only if it suspects one. After it reads or edits a file, the plugin adds a few lines about what that file does not show:

```text
CausalLoom, elsewhere in this repository (backend/open_webui/routers/channels.py):
- :119 route DELETE /api/v1/channels/{id}/delete is requested at src/lib/apis/channels/index.ts:144
```

At most six lines, each said once per conversation, and nothing when there is nothing to say. A note never blocks, delays by more than a second, or asks for anything. Turn it off with `CAUSALLOOM_NOTES=off`. Whether notes make an agent's edits better has not been measured.

## Reviewing changes

In Claude Code, ask for a review or run `/causalloom:review-change`. Four `bug-finder` agents read the change independently, each with its own focus (inputs, lost behaviour, neighbours, state and sequence). Then every candidate is checked against the code, and at most five findings are reported.

Measured on 36 real pull requests that introduced a bug, from 24 repositories not used during development, with a small model:

| | Bugs caught | Cost per review |
|---|---|---|
| One reading, search only | 13 of 36 | $0.007 |
| Four readings and a checker, search only | 18 of 36 | $0.037 |
| The `review-change` skill | **20 of 36** | $0.040 |

The gain comes mainly from independent readings and the check. That CausalLoom's tools add bugs on top of that is not shown: 20 against 18 is within chance. The skill uses about 6.7 times the tokens of one reading, and whether its other findings are correct was not measured. Details: [docs/verification-2026-12-26-review.md](./docs/verification-2026-12-26-review.md).

## Does it help? What was measured

This part is about understanding code, not reviewing it. Full method, numbers and caveats: [docs/verification-2026-12-25.md](./docs/verification-2026-12-25.md).

**One Claude Code model on call-graph questions, with and without the tools.** The prompt never mentioned the tools. Figures are means per question.

| Questions | | Correct (F1) | Tokens | Cost |
|---|---|---|---|---|
| 13, on 3 repositories the engine was not developed on | grep and read only | 0.998 | 51,831 | $0.071 |
| | with CausalLoom | 0.998 | 34,728 | $0.038 |
| 19, on 3 repositories used during development | grep and read only | 0.949 | 73,487 | $0.092 |
| | with CausalLoom | 0.986 | 32,251 | $0.052 |

The model chose the tools by itself in every run (32 of 32). In v0.5, with 17 tools, it did so in 1 of 19.

**Where it does not help.**

- "Who calls this directly?" is as cheap with grep when the name is unique or the group is small.
- On six open questions ("explain …", "how does … reach …") the mean cost was $0.054 against $0.065, and one of the six cost more. The quality of those answers was not graded.
- A strong model with grep already answers most of these questions correctly. The gain is mostly effort, not correctness.

**Is the graph right?** Direct callers compared with the TypeScript compiler, Pyright and rust-analyzer, on first contact with repositories the engine had not seen:

| | Precision | Recall | grep `name(` precision |
|---|---|---|---|
| trpc (TypeScript) | 1.00 | 0.95 | 0.49 |
| httpx (Python) | 1.00 | 0.77 (0.98 after fixes) | 0.27 |
| jinja (Python) | 0.70, see note | 0.97 | 0.60 |
| fd (Rust) | 0.98 | 0.94 | 0.25 |

Note: all 808 extra jinja edges are in test files, at calls where Pyright gives no answer (mostly `env`, a pytest fixture that returns an `Environment`). Pyright contradicts none of them.

## Limits

- Outside TypeScript and JavaScript, types are inferred from annotations, constructors, return values and context managers. A value of any other origin stays unresolved, and is reported as unresolved.
- Calls inside Vue and Svelte components are not in the graph; the components that import a function are listed beside its callers.
- No embeddings: `outline --query` compares words of names, paths and signatures. For a question in other words than the code uses, text search or reading is still needed.
- Not in the graph: `eval`, reflection, string-based dispatch, generated code, dependency-injection wiring, and languages not named above. Data flow inside functions is followed in TypeScript and JavaScript only.
- The first question on a large repository waits for the index: about 12 s for NestJS (2,400 files, 0.8 GB of memory at peak), under 1 s for Flask. After that about 0.15 s and 0.02 s. The index is cached in `~/.cache/causalloom` (or `CAUSALLOOM_CACHE_DIR`), never in your repository.

## The review tools

The 17 JSON tools of v0.5 (change sets, review units, context packets, investigations, hypotheses, source-to-effect candidates) are still there. They cost about 5,000 tokens of tool definitions, so they are off by default:

```bash
node plugin/dist/causalloom.mjs mcp . --tools=all
```

See [docs/architecture.md](./docs/architecture.md) for the engine and [docs/source-to-effect.md](./docs/source-to-effect.md) for the source-to-effect analysis and its programmatic API.

## Development

```bash
npm install && npm test && npm run eval
```

`npm run build` rebuilds `plugin/dist` after a change in `src`; `npm run build:check` fails when it is stale. What is not done yet: [docs/roadmap.md](./docs/roadmap.md).
