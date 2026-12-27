# Verification, 2026-12-26: finding bugs in real changes

Earlier evaluations measured call-graph answers, or used cases so small that every reviewer found every bug. This one asks the question that matters for a review tool: given a change that introduced a real bug, does the reviewer report that bug?

## Cases

- **Public benchmark.** [CRBugBench](https://github.com/malusamayo/CRBugBench): pull requests that introduced a bug, with the issue and the later fix as ground truth. The 235 tasks whose fix is in TypeScript, JavaScript, Python or Rust and whose change is at most 1,200 lines were split by repository, at random, before any result was seen: 30 for development, the rest held out. The final test used 36 held-out tasks from 24 repositories.
- **Own set, development only.** 134 introducing commits from hono, fastify, click and starlette. A case counts only if the test added with the later fix fails on the introducing commit while other tests in the same files pass. 16 were used.

The reviewer saw the base and the change as two commits, without later history. It could read and search, not run code. It was asked for at most five findings. The judge used the benchmark's own prompt and had to recognise the same faulty behaviour and root cause. "Caught" means a clear yes; partial matches do not count.

## Result on the 36 held-out changes

A small, cheap model, one run per case and condition:

| | Caught | Cost per review | Tokens per review | Findings reported |
|---|---|---|---|---|
| One reading, search only | 13 (36%) | $0.007 | 81,000 | 2.4 |
| Four readings and a checker, search only | 18 (50%) | $0.037 | 500,000 | 3.3 |
| Four focused readings and a checker, with CausalLoom (the `review-change` skill) | **20 (56%)** | $0.040 | 549,000 | 4.1 |

- **The skill caught 7 bugs the single reading missed, and missed none it caught** (exact McNemar test, p = 0.016).
- **Most of that comes from reading several times and checking, not from CausalLoom.** Between the two four-reading conditions the difference is 4 against 2 cases (p = 0.69): no evidence either way.
- The price is about 5.6 times the cost and 6.7 times the tokens of one reading.
- 14 of the 36 bugs were missed by all three.

## What the `review` tool alone does

One reading, same prompt, with and without the tool (development cases):

| | Search only | With `review` |
|---|---|---|
| Strong model, 46 cases | 28 caught, $0.14 | 30 caught, $0.15 |
| Small model, first run, 18 cases | 7 | 10 |
| Small model, repeated, 26 cases | 10 | 8 |

**No improvement in bugs found is demonstrated for the tool by itself.** The first small-model run looked like a gain and the repetition did not confirm it. The reviewer chose the tool without being told in all 46 strong-model runs.

## CHECK notes, without any model

On 73 development changes the tool printed 13 CHECK notes. Four stand on the line of the real bug:

| Change | Note |
|---|---|
| OpenBB #1970 | uses the result of `parse_known_args_and_warn()` without a check; 731 of 733 other places check it first |
| anki #1696 | `return` leaves the loop; the remaining items are not processed |
| vscode #76381 | ID `terminal.find` also appears in another contribution |
| keycloak #28464 | `t("htmlDisplayName")` is used twice in a file where labels are used once |

The rules were written after seeing these cases, so this shows what they can do, not how often they will. The models also found these four bugs without the notes.

## Why bugs are missed

From reading the misses of the first 30 runs: the reviewer had usually read the code. It did not think of the trigger (the file system root as a prefix, a page reload, another working directory), stopped after one or two findings, or the bug needed something reading does not show (a template that silently renders nothing, a kernel version, a browser layout). Repeating a review finds different bugs each time: with the small model one reading caught 42% of 19 development cases, three together 55%, five 67%.

## What this does not show

- **Whether the other findings are right.** Only the known bug was judged. The skill reports more findings than one reading (4.1 against 2.4); some will be false.
- **A strong model with the skill.** Not run, for cost.
- **Reviewers that run code.** Not measured. Several misses would need it.
- **The numbers for the skill as installed.** The test ran the skill's own texts as separate processes, not as subagents. The loaded plugin was only checked once, on a development case: it started four `bug-finder` agents, all four called `review`, and the known bug came first in the report ($0.02).
- One run per case, and one judge family. A cheaper judge decided first; a stronger one re-judged every case where conditions differed or a match was partial (3 of 57 verdicts changed).
- The models may have seen these public repositories, fixes included. That applies to all conditions alike.
