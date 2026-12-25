/**
 * The compact agent tools on the command line, for agents and people that work
 * through a shell instead of MCP. Same answers as the MCP tools.
 */
import path from 'node:path';
import { Engine } from './engine.mjs';
import { CompactTools, validateCompactArgs } from './mcp/compact-tools.mjs';

// `explain <directory> <function>` predates these commands; the symbol form is `explain <symbol>`.
export const COMPACT_COMMANDS = new Set(['outline', 'trace', 'symbol', 'changes']);

export const COMPACT_USAGE = `  causalloom outline [path] [--query "words"]            # map of the repository, a directory or a file
  causalloom symbol <name>                                # source, callers, callees, hierarchy, tests
  causalloom trace <name> [--callees] [--depth 3] [--to name] [--path dir] [--tests]
  causalloom changes [--base main] [--head HEAD]          # what a diff changed and what it affects
     (all four: --root <directory>, default the current one)
`;

export async function runCompactCommand(command, argv, { out = console.log } = {}) {
  const args = {};
  const positional = [];
  let root = '.';
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${value} needs a value.`); return argv[++i]; };
    if (value === '--root') root = next();
    else if (value === '--callees') args.direction = 'callees';
    else if (value === '--callers') args.direction = 'callers';
    else if (value === '--depth') args.depth = Number(next());
    else if (value === '--tests') args.tests = true;
    else if (value === '--no-source') args.source = false;
    else if (['--query', '--to', '--path', '--base', '--head'].includes(value)) args[value.slice(2)] = next();
    else if (value.startsWith('--')) throw new Error(`Unknown option ${value}.`);
    else positional.push(value);
  }
  const name = command === 'symbol' ? 'explain' : command;
  if (positional.length > 1 || (positional.length && name === 'changes')) throw new Error(`${command} takes ${name === 'changes' ? 'no' : 'one'} name; got: ${positional.join(' ')}`);
  if (positional.length) args[name === 'outline' ? 'path' : 'symbol'] = positional[0];
  const engine = new Engine(path.resolve(root));
  try { out(await new CompactTools(engine).call(name, validateCompactArgs(name, args))); } finally { await engine.close(); }
}
