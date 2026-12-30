/**
 * CausalLoom inside another Node program, without a server process.
 *
 *   import { createEngine } from 'causalloom';
 *   const code = createEngine('/path/to/repository');
 *   const { text, data } = await code.impact('src/a.ts:save');
 *   await code.close();
 *
 * `text` is what a model reads, `data` is the same as plain objects. The files
 * are read from disk on every call, and only what changed is analysed again.
 */
import path from 'node:path';
import { Engine } from './engine.mjs';
import { COMPACT_TOOLS, CompactTools, validateCompactArgs } from './mcp/compact-tools.mjs';

/**
 * @param {string} root repository directory
 * @param {{ cacheDir?: string|false, with?: string[] }} [options]
 *   cacheDir: false keeps the index in memory only. with: other checkouts whose routes and events are linked.
 */
export function createEngine(root, { cacheDir, with: linked } = {}) {
  const engine = new Engine(path.resolve(root), { cacheDir, linked });
  const tools = new CompactTools(engine);
  const run = async (name, args, signal) => {
    const data = {};
    const given = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
    const text = await tools.call(name, validateCompactArgs(name, given), { signal, data });
    return { text, data: Object.keys(data).length ? data : null };
  };
  return {
    /** Tool definitions (name, description, inputSchema) to hand to a model; answer them with call(). */
    tools: COMPACT_TOOLS,
    call: (name, args = {}, { signal } = {}) => run(name, args, signal),
    outline: (args = {}, { signal } = {}) => run('outline', args, signal),
    explain: (symbol, args = {}, { signal } = {}) => run('explain', { ...args, symbol }, signal),
    trace: (symbol, args = {}, { signal } = {}) => run('trace', { ...args, symbol }, signal),
    /** Before an edit: all callers up to `depth` levels, which no test reaches, and the routes and commands they serve. */
    impact: (symbol, { depth = 4, ...args } = {}, { signal } = {}) => run('trace', { ...args, symbol, depth, direction: 'callers' }, signal),
    /** Before a parameter is removed: the call sites that pass it. */
    withoutParameter: (symbol, parameter, { signal } = {}) => run('trace', { symbol, without: parameter }, signal),
    unused: (args = {}, { signal } = {}) => run('unused', args, signal),
    review: (args = {}, { signal } = {}) => run('review', args, signal),
    close: () => engine.close()
  };
}
