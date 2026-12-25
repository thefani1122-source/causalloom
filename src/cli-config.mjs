/**
 * `causalloom config <agent>`: print the MCP configuration for an agent, with
 * this installation's path filled in. It prints; it never edits a user's files.
 */
import { fileURLToPath } from 'node:url';

export const CONFIG_AGENTS = ['claude', 'codex', 'cursor', 'vscode', 'gemini', 'opencode', 'json'];

export function agentConfig(agent, script) {
  const json = value => JSON.stringify(value, null, 2);
  const server = (...extra) => ({ command: 'node', args: [script, 'mcp', ...extra] });
  switch (agent) {
    case 'claude': return `# Plugin (recommended): see README. Or only the MCP server, for every project:\nclaude mcp add --scope user causalloom -- node ${JSON.stringify(script)} mcp`;
    case 'codex': return `# ~/.codex/config.toml\n[mcp_servers.causalloom]\ncommand = "node"\nargs = [${JSON.stringify(script)}, "mcp"]\nstartup_timeout_sec = 20\ntool_timeout_sec = 120`;
    case 'cursor': return `// .cursor/mcp.json in the project, or ~/.cursor/mcp.json\n${json({ mcpServers: { causalloom: server('${workspaceFolder}') } })}`;
    case 'vscode': return `// .vscode/mcp.json\n${json({ servers: { causalloom: { type: 'stdio', ...server('${workspaceFolder}') } } })}`;
    case 'gemini': return `// ~/.gemini/settings.json\n${json({ mcpServers: { causalloom: { ...server(), timeout: 120000 } } })}`;
    case 'opencode': return `// opencode.json\n${json({ mcp: { causalloom: { type: 'local', command: ['node', script, 'mcp'], enabled: true, timeout: 120000 } } })}`;
    case 'json': return json({ mcpServers: { causalloom: server() } });
    default: throw new Error(`Unknown agent "${agent ?? ''}". One of: ${CONFIG_AGENTS.join(', ')}.`);
  }
}

export function runConfigCommand(agent, { out = console.log } = {}) {
  // In the sources this module sits beside cli.mjs; in the bundle it is the CLI.
  const own = fileURLToPath(import.meta.url);
  out(agentConfig(agent, own.endsWith('cli-config.mjs') ? own.replace(/cli-config\.mjs$/, 'cli.mjs') : own));
}
