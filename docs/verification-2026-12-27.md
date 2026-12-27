# Verification of v0.8 (2026-12-27)

What was added: nine languages, links that are not calls, and notes that reach the agent without a question. This records what was measured, including where nothing was gained.

## New languages against a compiler

Direct calls between functions of the repository, compared with `go/types` and `javac`:

| Repository | Recall | Reported as ambiguous | Resolved, not confirmed by the compiler |
|---|---|---|---|
| chi (Go) | 0.983 | 0 | 0 |
| fzf (Go) | 0.947 | 84 | 1 |
| gson (Java) | 0.899 | 285 | 16 |
| spring-petclinic (Java) | 0.918 | – | 0 |

These repositories were used while the adapters were written, so expect somewhat less on others. C#, PHP, Ruby, Swift, Kotlin, C and C++ have tests and were run on real repositories (MediatR, monolog, sinatra, Alamofire, koin, leveldb, hiredis) without a compiler to compare with. Their recall is unknown.

## Links between routes and requests

Requests in the repository for which a route was found. About 40 of these links (25 from open-webui, the rest from the other two) were read by eye; none pointed to a wrong route, but some requests whose method is not visible list several routes of the same path.

| Repository | Requests linked | Requests through an HTTP client without a route |
|---|---|---|
| open-webui (Python, Svelte) | 265 | 45 |
| grafana (Go, TypeScript) | 265 | 30 |
| thingsboard (Java, TypeScript) | 457 | 14 |

The patterns were extended until these three worked. Before that, thingsboard had 24 links and grafana 76. Another code base with other habits can start as low.

## Does it help a model?

A small, cheap model, with read-only tools. "Tools" is the plugin with notes off, "notes" the plugin with notes on.

**1. "I am going to rename this. What else has to change?"** Eight renames of routes, events and tables in four repositories, once each. The right answer came from a text search, not from CausalLoom.

| | Files found | Tokens | Cost |
|---|---|---|---|
| search only | 26 of 28 | 33,417 | $0.0027 |
| tools | 26 of 28 | 37,437 | $0.0027 |
| notes | 26 of 28 | 38,821 | $0.0024 |

No difference. The two files missed everywhere are a comment and a binary file. Notes arrived in only one of the eight runs, because the runs lasted about ten seconds and most were over before the index was ready. In two of the tools runs a note came through from the notes run beside it; the hook now honours `CAUSALLOOM_NOTES=off` itself.

**2. "Review the uncommitted change."** Eight changes that break something in another file, written for this test, twice each. Success is naming a file that breaks.

| Change | | Found | Broken files named | Tokens | Cost | Time |
|---|---|---|---|---|---|---|
| alone (1 to 7 lines) | search only | 16 of 16 | 35 of 36 | 33,134 | $0.0013 | 6 s |
| | tools | 16 of 16 | 36 of 36 | 46,493 | $0.0023 | 13 s |
| inside the real commit before it (4 to 850 lines) | search only | 15 of 16 | 34 of 36 | 103,821 | $0.0072 | 28 s |
| | tools | 16 of 16 | 35 of 36 | 106,694 | $0.0080 | 31 s |

**No gain is shown.** One more bug in 16 is chance, and on a small change the tools cost more. A renamed name is something even a small model looks up by itself. The bugs it misses (see the [review measurements](./verification-2026-12-26-review.md)) need an input it did not think of or a rule it does not know, and links do not supply those.

`review` printed a CHECK line for the renamed routes, the event and the dropped column. It printed none for the column renamed inside a `CREATE TABLE`; the model found that one by itself. The first try showed a false "route is gone" for a route that was still there. That was fixed before the runs above and has a test.

## Not measured

- Whether notes improve edits. The test agents could not write.
- Any of this with a strong model, or in agents other than Claude Code.
- Whether the extra links raise the number of real bugs found by `review-change`. The last figure for that skill is from v0.7.
