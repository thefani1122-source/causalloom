---
name: review-change
description: Find the bugs in a pull request, branch, commit or uncommitted change. Use for any code review, and to check your own finished work before handing it over. Read-only.
argument-hint: "[base branch or commit] [focus]"
---

Review request: $ARGUMENTS

Goal: the defects a user would hit, each with a concrete trigger. Not style, naming or missing tests.

1. **Read the change whole.** Call `review` (pass `base` if one was given) and every further page it announces. It prints each changed function in full, what was removed, the lines that call it, siblings that were not changed, and CHECK notes. Read the commit message or description for the intent.
2. **Go block by block and write down candidates.** For every numbered block ask:
   - Which input breaks each new condition, early return, loop, conversion or default? Try empty, missing, zero, first, last, the root or boundary value, duplicates, other letter case, other type, a second call, state restored from an earlier session, another option switched on, another platform or directory.
   - What did the removed lines do, and what does it now?
   - Do the callers shown pass something the new code mishandles, or rely on something it no longer does?
   - Do siblings handle a case, option or error that this code does not? Does the same change belong in them too?
   - Every CHECK note is a candidate until you have looked at it.
3. **Second look.** Return to the blocks that produced nothing and to code the change relies on but does not touch. Use `explain` or `trace` for a function you need to see.
4. **Try to refute each candidate** by reading the lines involved. Drop it only when a line you can quote refutes it. "Unlikely" and "probably intended" do not. If you may run code, reproduce it with the smallest script or test; say whether you did.
5. **Report** at most five findings unless asked for more, ordered by how soon a real user runs into them: file and line, trigger, expected and actual behaviour. Then say in one line what you did not check. Do not modify files.
