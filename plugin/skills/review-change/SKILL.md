---
name: review-change
description: Find the bugs in a pull request, branch, commit or uncommitted change. Use for any code review, and to check your own finished work before handing it over. Read-only.
argument-hint: "[base branch or commit] [focus]"
---

Review request: $ARGUMENTS

Goal: the defects a user would run into, each with a concrete trigger. One reading of a change finds only some of its bugs, and which ones varies from reading to reading. So several independent readings come first, and a strict check second.

## 1. Four independent readings

Start four `bug-finder` agents at the same time, one per focus. Give each the base to compare against (none means the default branch) and its focus, nothing else; do not share findings between them. If you can choose their model, a small, cheap one is enough. Without subagents, make the four readings yourself, one after the other, and write down the candidates of each before starting the next.

- **Inputs**: for each new condition, loop, conversion, default and early return, the input that breaks it: empty, missing, zero, first, last, root or boundary value, duplicates, other letter case, other type or encoding.
- **Lost behaviour**: what the removed and replaced lines did, whether something still does it, and whether every caller still gets what it relies on.
- **Neighbours**: siblings, options, lists, templates, configuration and platforms that need the same change or that this code should respect and does not; helpers it relies on that were written for another case.
- **State and sequence**: a second call, repeated or overlapping use, shared or reused objects, cleanup after an error, order of events, cached or saved state, and whether the change does what its description says from start to end.

## 2. Check

Collect all candidates and merge duplicates. For each one, read the code it names, including what it calls and who calls it (`explain`, `trace`), and try to refute it. Refuted means: a line you can quote shows that the trigger cannot happen or that the result is right. "Unlikely", "probably intended" and "it was already like that, but is now reached more often" do not refute it. If you may run code, reproduce it with the smallest script or test.

## 3. Report

At most five findings unless asked for more. First: wrong results, crashes and lost data in ordinary use of what the change is for. Last: rare platforms, theoretical races, performance. Several readings naming the same thing counts in its favour. For each: file and line, trigger, expected and actual behaviour, and whether you reproduced it. Then one line on what was not checked. Do not modify files.
