/**
 * Command-line access to the code-intelligence engine. Every command goes
 * through the same IntelTools layer the MCP server uses, so the CLI and the
 * agent tools return the same data. Commands that need a change set analyze it
 * in-process (a change-set handle does not outlive one CLI invocation).
 */
import path from 'node:path';
import { Engine } from './engine.mjs';
import { IntelTools, INTEL_TOOLS, INTEL_TOOL_NAMES, validateIntelArgs } from './mcp/intel-tools.mjs';

export const INTEL_COMMANDS = new Set(['overview', 'symbols', 'change', 'impact', 'context', 'investigate', 'tool', 'index']);

export const INTEL_USAGE = `
Code intelligence (read-only; output is evidence for a reviewer, not a verdict):
  causalloom overview <directory>
  causalloom index <directory>                       # build/refresh the index; print timing and resolution statistics
  causalloom symbols <directory> <query> [--kind function] [--limit 25]
  causalloom change <directory> [--base main] [--head HEAD] [--no-merge-base] [--files]
  causalloom impact <directory> [--base main] [--head HEAD] [--symbol name|s:id]... [--depth 3]
  causalloom context <directory> (--symbol name|s:id... | --unit u1 | --path file [--lines 10-40])
                     [--depth symbol|direct|impact|investigation|architecture] [--budget 24000] [--base main] [--head HEAD]
  causalloom investigate <directory> <concern> (--symbol name|s:id... | --unit u1) [--base main] [--head HEAD]
  causalloom tool <directory> <tool-name> '<json arguments>' [--base main] [--head HEAD]   # any MCP engine tool

Without --head, change commands compare against the working tree. Without --base,
the default branch (origin/HEAD, main or master) is used. The index cache lives in
CAUSALLOOM_CACHE_DIR or ~/.cache/causalloom, never inside the repository.`;

function parse(args) {
  const options = { positional: [], symbols: [] };
  for (let i = 0; i < args.length; i++) {
    const value = args[i];
    const next = () => { if (i + 1 >= args.length) throw new Error(`${value} needs a value.`); return args[++i]; };
    switch (value) {
      case '--base': options.base = next(); break;
      case '--head': options.head = next(); break;
      case '--no-merge-base': options.useMergeBase = false; break;
      case '--files': options.files = true; break;
      case '--symbol': options.symbols.push(next()); break;
      case '--unit': options.unit = next(); break;
      case '--path': options.path = next(); break;
      case '--lines': { const [start, end] = next().split('-').map(Number); options.lines = [start, end ?? start]; break; }
      case '--depth': options.depth = next(); break;
      case '--budget': options.budget = Number(next()); break;
      case '--kind': options.kind = next(); break;
      case '--limit': options.limit = Number(next()); break;
      case '--offset': options.offset = Number(next()); break;
      default:
        if (value.startsWith('--')) throw new Error(`Unknown option ${value}.`);
        options.positional.push(value);
    }
  }
  return options;
}

const call = async (tools, name, args) => tools.call(name, validateIntelArgs(name, args));

/** Resolve a symbol given as an id or a (qualified) name; ambiguity is reported, never guessed. */
async function resolveSymbol(tools, text) {
  if (text.startsWith('s:')) return text;
  const found = await call(tools, 'find_symbols', { query: text, limit: 100 });
  const exact = found.items.filter(item => item.qualifiedName === text || item.name === text);
  const candidates = exact.length ? exact : found.items;
  const nonTest = candidates.filter(item => item.role !== 'test');
  const pick = nonTest.length ? nonTest : candidates;
  if (pick.length === 1) return pick[0].id;
  if (!pick.length) throw new Error(`No symbol matches "${text}".`);
  const list = pick.slice(0, 15).map(item => `  ${item.id}  ${item.kind} ${item.qualifiedName ?? item.name}  ${item.file}:${item.lines?.[0] ?? item.line ?? ''}`).join('\n');
  throw new Error(`"${text}" matches ${pick.length} symbols; pass one id with --symbol:\n${list}`);
}

async function withChangeSet(tools, options, required) {
  if (!required && options.base === undefined && options.head === undefined) return null;
  const change = await call(tools, 'analyze_change', { ...(options.base ? { base: options.base } : {}), ...(options.head ? { head: options.head } : {}), ...(options.useMergeBase === false ? { useMergeBase: false } : {}) });
  return change;
}

export async function runIntelCommand(command, target, rest, { out = console.log } = {}) {
  const root = path.resolve(target);
  const options = parse(rest);
  const engine = new Engine(root);
  const tools = new IntelTools(engine);
  const print = value => out(JSON.stringify(value, null, 2));

  switch (command) {
    case 'overview': return print(await call(tools, 'repository_overview', {}));
    case 'index': {
      const started = performance.now();
      const index = await engine.refresh();
      return print({ root, snapshot: index.snapshot.id, elapsedMs: Math.round(performance.now() - started), index: index.summary() });
    }
    case 'symbols': {
      const query = options.positional[0];
      if (!query) throw new Error('symbols needs a query.');
      return print(await call(tools, 'find_symbols', { query, ...(options.kind ? { kind: options.kind } : {}), ...(options.limit ? { limit: options.limit } : {}), ...(options.offset ? { offset: options.offset } : {}) }));
    }
    case 'change': {
      const change = await withChangeSet(tools, options, true);
      if (!options.files) return print(change);
      return print({ ...change, files: await call(tools, 'list_changes', { changeSetId: change.changeSetId, view: 'files', limit: options.limit ?? 200 }) });
    }
    case 'impact': {
      const change = await withChangeSet(tools, options, !options.symbols.length);
      const symbolIds = [];
      for (const text of options.symbols) symbolIds.push(await resolveSymbol(tools, text));
      return print(await call(tools, 'change_impact', { ...(change ? { changeSetId: change.changeSetId } : {}), ...(symbolIds.length ? { symbolIds } : {}), ...(options.unit ? { unit: options.unit } : {}), ...(options.depth ? { maxDepth: Number(options.depth) } : {}), ...(options.limit ? { limit: options.limit } : {}) }));
    }
    case 'context': {
      const change = await withChangeSet(tools, options, Boolean(options.unit));
      const symbolIds = [];
      for (const text of options.symbols) symbolIds.push(await resolveSymbol(tools, text));
      return print(await call(tools, 'get_context', {
        ...(change ? { changeSetId: change.changeSetId } : {}),
        ...(symbolIds.length ? { symbolIds } : {}), ...(options.unit ? { unit: options.unit } : {}),
        ...(options.path ? { path: options.path, ...(options.lines ? { startLine: options.lines[0], endLine: options.lines[1] } : {}) } : {}),
        ...(options.depth ? { depth: options.depth } : {}), ...(options.budget ? { budgetChars: options.budget } : {})
      }));
    }
    case 'investigate': {
      const concern = options.positional[0];
      if (!concern) throw new Error('investigate needs a concern.');
      const change = await withChangeSet(tools, options, Boolean(options.unit));
      const symbolIds = [];
      for (const text of options.symbols) symbolIds.push(await resolveSymbol(tools, text));
      return print(await call(tools, 'investigate', { concern, ...(change ? { changeSetId: change.changeSetId } : {}), ...(symbolIds.length ? { symbolIds } : {}), ...(options.unit ? { unit: options.unit } : {}), ...(options.limit ? { limit: options.limit } : {}) }));
    }
    case 'tool': {
      const [name, json = '{}'] = options.positional;
      if (!INTEL_TOOL_NAMES.has(name)) throw new Error(`Unknown engine tool ${name}. Tools: ${INTEL_TOOLS.map(tool => tool.name).join(', ')}.`);
      const args = JSON.parse(json);
      const definition = INTEL_TOOLS.find(tool => tool.name === name);
      if (name !== 'analyze_change' && 'changeSetId' in definition.inputSchema.properties && args.changeSetId === undefined && (options.base !== undefined || options.head !== undefined)) {
        args.changeSetId = (await withChangeSet(tools, options, true)).changeSetId;
      }
      try { return print(await call(tools, name, args)); }
      catch (error) {
        if (/call analyze_change first/.test(error.message)) throw new Error(`${error.message} From the CLI, pass --base and/or --head so the change is analyzed in the same run.`);
        throw error;
      }
    }
    default: throw new Error(`Unknown command ${command}.`);
  }
}
