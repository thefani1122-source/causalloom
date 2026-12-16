#!/bin/sh
# usage: agent.sh <condition> <prompt_file> <mcp_config>   (cwd = the case repository)
# MODEL: the Claude Code model to evaluate (the same for every condition). Run from the case repository.
COND="$1"; PROMPT_FILE="$2"; MCP="$3"
GIT='Bash(git diff:*),Bash(git log:*),Bash(git show:*),Bash(git status:*)'
RUN='Bash(node:*),Bash(python3:*),Bash(npm test:*)'
case "$COND" in
  A) ALLOW="$GIT" ;;
  Ax) ALLOW="$GIT,$RUN" ;;
  B|Bt|Bp) ALLOW="$GIT,mcp__causalloom" ;;
  C) ALLOW="$GIT,mcp__causalloom,$RUN" ;;
esac
exec claude -p "$(cat "$PROMPT_FILE")" \
  --model "$MODEL" --output-format stream-json --verbose \
  --no-session-persistence --strict-mcp-config --mcp-config "$MCP" \
  --setting-sources "" --disable-slash-commands --permission-mode dontAsk \
  --tools "Read,Grep,Glob,Bash" --allowedTools "$ALLOW" --max-budget-usd 4
