/**
 * The compact agent tools on the command line, for agents and people that work
 * through a shell instead of MCP. Same answers as the MCP tools.
 */
import { statSync } from 'node:fs';
import path from 'node:path';
import { Engine } from './engine.mjs';
import { CompactTools, validateCompactArgs } from './mcp/compact-tools.mjs';

// `explain <directory> <function>` predates these commands; the symbol form is `explain <symbol>`.
export const COMPACT_COMMANDS = new Set(['outline', 'trace', 'symbol', 'unused', 'review', 'changes']);

/** `review <directory> [request]` is the older source-to-effect review; the new one names no directory. */
export const sourceToEffectReview = (command, [first]) => command === 'review' && first !== undefined && !first.startsWith('--') && statSync(first, { throwIfNoEntry: false })?.isDirectory() === true;

export const COMPACT_USAGE = `  causalloom outline [path] [--query "words"]            # map of the repository, a directory or a file
  causalloom symbol <name>                                # source, callers, callees, tests, history; also an env variable, table.column, event or /route
  causalloom trace <name> [--callees] [--depth 3] [--to name] [--without parameter] [--path dir] [--tests]
  causalloom unused [path] [--all]                        # code nothing refers to, and files nothing imports
  causalloom review [--base main] [--head HEAD] [--path dir] [--page 2]   # a change with all it takes to judge it
  causalloom changes [--base main] [--head HEAD]          # the same change, names only
     (all: --root <directory>, default the current one; --json: plain data, for trace and unused; --with <directory>: another checkout to link routes and events with)
`;

export async function runCompactCommand(command, argv, { out = console.log } = {}) {
  const args = {};
  const positional = [];
  let root = '.';
  let json = null;
  const linked = [];
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${value} needs a value.`); return argv[++i]; };
    if (value === '--root') root = next();
    else if (value === '--with') linked.push(next());
    else if (value === '--callees') args.direction = 'callees';
    else if (value === '--callers') args.direction = 'callers';
    else if (value === '--depth') args.depth = Number(next());
    else if (value === '--without') args.without = next();
    else if (value === '--page') args.page = Number(next());
    else if (value === '--tests') args.tests = true;
    else if (value === '--all') args.all = true;
    else if (value === '--json') json = {};
    else if (value === '--no-source') args.source = false;
    else if (['--query', '--to', '--path', '--base', '--head'].includes(value)) args[value.slice(2)] = next();
    else if (value.startsWith('--')) throw new Error(`Unknown option ${value}.`);
    else positional.push(value);
  }
  const name = command === 'symbol' ? 'explain' : command;
  if (positional.length > 1 || (positional.length && ['review', 'changes'].includes(name))) throw new Error(`${command} takes ${['review', 'changes'].includes(name) ? 'no' : 'one'} name; got: ${positional.join(' ')}`);
  if (positional.length) args[['outline', 'unused'].includes(name) ? 'path' : 'symbol'] = positional[0];
  if (json && !['trace', 'unused'].includes(name)) throw new Error('--json works with trace and unused.');
  if (linked.length) process.env.CAUSALLOOM_WITH = linked.join(path.delimiter);
  const engine = new Engine(path.resolve(root));
  try { const text = await new CompactTools(engine).call(name, validateCompactArgs(name, args), { data: json ?? undefined }); out(json ? JSON.stringify(json, null, 2) : text); } finally { await engine.close(); }
}
