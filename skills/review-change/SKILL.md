---
name: review-change
description: Review a pull request, branch or working-tree diff with CausalLoom - find what the change affects outside the files it touches. Read-only.
argument-hint: "[base branch] [focus]"
---

Review request: $ARGUMENTS

You are the reviewer. CausalLoom shows what changed and what it reaches; it never judges, and an empty section is not proof that a change is safe.

1. Call `changes` (pass `base` if one was given). Read the diff itself as well.
2. Start with what the diff does not show: callers in files it does not touch, references left to removed or renamed symbols and fields, async behaviour changes.
3. For each symbol marked `!` (signature or visibility) or whose behaviour changed, `trace` its callers with `depth: 2` and check that they still hold with the new contract. Use `explain` when you need a caller's code.
4. Try to disprove each suspected defect by reading the lines involved. Run the narrowest relevant test if execution is allowed.
5. Report only defects you can support, each with file and line, trigger, expected and actual behaviour, and whether you reproduced it. Say what you did not check. Do not modify files.
