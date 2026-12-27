#!/usr/bin/env node
/**
 * Claude Code PostToolUse hook: passes the event to the running CausalLoom
 * server and prints what it knows. It never blocks or fails a tool call: no
 * server, no answer within a second, or nothing to say all end in silence.
 */
import { unlinkSync } from 'node:fs';
import { connect } from 'node:net';
import { endpointsOf } from './endpoint.mjs';

if (/^(?:0|off|false|no)$/i.test(process.env.CAUSALLOOM_NOTES ?? '')) process.exit(0);
const LIMIT = 1000;
setTimeout(() => process.exit(0), LIMIT);

const ask = (endpoint, line) => new Promise(resolve => {
  const socket = connect(endpoint);
  let text = '';
  socket.setEncoding('utf8');
  socket.on('connect', () => socket.write(`${line}\n`));
  socket.on('data', chunk => { text += chunk; });
  socket.on('end', () => { try { resolve(JSON.parse(text).text); } catch { resolve(''); } });
  socket.on('error', error => { if (error.code === 'ECONNREFUSED' && process.platform !== 'win32') try { unlinkSync(endpoint); } catch { /* somebody else removed it */ } resolve(null); });
});

try {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const event = JSON.parse(input);
  // The server needs the place of an edit, not the file it produced.
  const { file_path, offset, limit, old_string, new_string, edits } = event.tool_input ?? {};
  const line = JSON.stringify({ tool_name: event.tool_name, tool_input: { file_path, offset, limit, old_string, new_string, edits }, session_id: event.session_id, agent_id: event.agent_id, cwd: event.cwd });
  for (const endpoint of endpointsOf(process.env.CLAUDE_PROJECT_DIR || event.cwd || process.cwd())) {
    const text = await ask(endpoint, line);
    if (text === null) continue;
    if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event.hook_event_name ?? 'PostToolUse', additionalContext: text } }));
    break;
  }
} catch { /* silence */ }
process.exitCode = 0;
setImmediate(() => process.exit(0));
