/**
 * The default agent surface: five tools that answer in compact text.
 *
 *   outline   where things are: repository, directory, file, or search by words
 *   explain   everything needed to understand one symbol, in one call
 *   trace     who reaches a symbol, what it reaches, or how A reaches B
 *   review    a change with everything needed to judge it: whole functions, callers, siblings, deviations
 *
 * Symbols are named the way people name them (`Class.method`, `file.ts:name`,
 * `file.ts:42`), never by opaque ids. Each answer is complete for its question
 * or says exactly what is missing, so the agent does not need to re-check it
 * with text search. Relationships that depend on runtime dispatch are marked
 * `?`; call sites the analysis could not resolve are counted, not hidden.
 */
import { CALLABLE_KINDS, RESOLUTION, TYPE_KINDS } from '../languages/contract.mjs';
import { defaultBase, WORKTREE } from '../change/git-revisions.mjs';
import { hiddenCallers, notIndexed, whyNotIndexed } from '../intel/blind-spots.mjs';
import { historyOf, lastCoverage, linksOf } from '../intel/links.mjs';
import { entryFiles, nearestTest, routeAround, routeName, testReach } from '../intel/entries.mjs';
import { findUnused } from '../intel/unused.mjs';
import { withoutParameter } from './signature.mjs';
import { explainName, mentions } from './names.mjs';
import { linkNotes } from '../notes/notes.mjs';
import { reviewDossier } from '../change/dossier.mjs';

const string = (description, maxLength = 400) => ({ type: 'string', description, maxLength });
const tool = (name, title, description, properties, required = []) => ({
  name, title, description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { 'anthropic/alwaysLoad': true }
});

const SYMBOL = 'Class.method, function name, path/file.ts:name, or path/file.ts:line.';

export const COMPACT_TOOLS = [
  tool('outline', 'Map the code', 'Find where code lives. No arguments: map of the repository. `path` to a directory: its files and exported symbols; to a file: every symbol with signature and line. `query`: rank symbols by the words you know (name parts, concept, file name).', {
    path: string('Directory or file, relative to the repository.'),
    query: string('Words to search in symbol names, paths and signatures, e.g. "retry backoff".')
  }),
  tool('explain', 'Explain a symbol', 'One function, method or class in a single call: source, signature, who calls it, what it calls, what it implements or overrides, tests that reach it, and the last commits that changed it. Also takes a name that is no symbol: an environment variable, table, table.column, event name or route ("POST /api/orders/:id") - who defines it and who uses it.', {
    symbol: string(SYMBOL),
    source: { type: 'boolean', description: 'Include the source (default true).' }
  }, ['symbol']),
  tool('trace', 'Trace calls', 'Follow calls across files, resolved by type, not name. direction "callers" (default): every function that reaches the symbol up to `depth` levels, which no test reaches, and the routes and commands they serve - use before changing it. "callees": everything it reaches. `to`: the call path from `symbol` to that symbol.', {
    symbol: string(SYMBOL),
    direction: { type: 'string', enum: ['callers', 'callees'], description: 'Default callers.' },
    depth: { type: 'integer', minimum: 1, maximum: 8, description: 'Levels to follow (default 1).' },
    to: string(`Find how \`symbol\` reaches this symbol. ${SYMBOL}`),
    without: string('A parameter of `symbol`: list the call sites that pass it.'),
    path: string('Only list results under this path.'),
    tests: { type: 'boolean', description: 'List test code too (default false: only counted).' }
  }, ['symbol']),
  tool('unused', 'Find unused code', 'Find code to remove: functions, classes, types and methods nothing refers to, exports only tests use, and files nothing imports. Marks findings something it cannot follow may still reach.', {
    path: string('Only this file or directory.'),
    all: { type: 'boolean', description: 'No limit, and exports only their own file uses (default false).' }
  }),
  tool('review', 'Review a change', 'Start every code review, and every check of your own change, here. Returns each changed function in full with the change marked, the conditions it removed, the actual lines that call it, parallel implementations that were not changed, and CHECK notes where the change departs from the rest of the repository. Default: everything on this branch, committed or not, against the default branch.', {
    base: string('Base revision, e.g. main or HEAD~1 (default: the default branch; the last commit when there is nothing beyond it).'),
    head: string('Head revision (default: working tree).'),
    path: string('Only this file or directory.'),
    page: { type: 'integer', minimum: 1, maximum: 50, description: 'Next part of a large change.' }
  })
];
export const COMPACT_TOOL_NAMES = new Set(COMPACT_TOOLS.map(item => item.name));

export const COMPACT_INSTRUCTIONS = 'CausalLoom answers code-structure questions from a type-aware index of this repository (TypeScript/JavaScript through the TypeScript compiler; Python, Rust, Go, Java, Kotlin, C#, PHP, Ruby, Swift, C and C++ through type inference). Use trace for who calls / what is affected / which tests, routes and commands it reaches / which calls pass a parameter / how does A reach B, explain to understand a symbol, outline to find code, unused before removing code, review to review a diff or check a finished change. Results already follow imports, inheritance, closures and re-exports, so there is no need to repeat them with grep; calls it could not resolve are listed as such, check those. explain, outline of a file and review also name what is linked by a string rather than a call: routes and the code that requests them, tables and queries, events and handlers; these are found by pattern, so a missing link proves nothing. Use text search for strings, comments, config and other languages. "?" marks a call that depends on runtime dispatch.';

const MAX_ROWS = 220;
const MAX_SOURCE_LINES = 220;
/** Signature on one line, without the leading keywords the kind already says and without a body. */
const brief = (symbol, max) => {
  const text = (symbol.signature || symbol.name).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
  const head = TYPE_KINDS.has(symbol.kind) && symbol.kind !== 'type' ? text.replace(/\s*\{.*$/s, '') : text;
  return cut(head.replace(/^(?:(?:export|default|declare|abstract|pub(?:\([^)]*\))?|class|interface|function|type|struct|enum|trait|fn|def)\s+)+/, '').replace(/\s*[{:]\s*$/, ''), max);
};
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const lineList = (lines, max = 8) => { const all = [...new Set(lines)].sort((a, b) => a - b); return `${all.slice(0, max).map(line => `:${line}`).join(',')}${all.length > max ? ` +${all.length - max}` : ''}`; };

export function validateCompactArgs(name, raw) {
  const definition = COMPACT_TOOLS.find(item => item.name === (name === 'changes' ? 'review' : name));
  if (!definition) throw new Error(`Unknown CausalLoom tool: ${name}`);
  const args = raw ?? {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object.');
  const { properties, required } = definition.inputSchema;
  for (const [key, value] of Object.entries(args)) {
    const schema = properties[key];
    if (!schema) throw new Error(`Unknown argument "${key}". ${name} takes: ${Object.keys(properties).join(', ')}.`);
    if (schema.type === 'string' && (typeof value !== 'string' || value.length > (schema.maxLength ?? 400))) throw new Error(`${key} must be a string of at most ${schema.maxLength ?? 400} characters.`);
    if (schema.enum && !schema.enum.includes(value)) throw new Error(`${key} must be one of ${schema.enum.join(', ')}.`);
    if (schema.type === 'boolean' && typeof value !== 'boolean') throw new Error(`${key} must be true or false.`);
    if (schema.type === 'integer' && (!Number.isInteger(value) || value < schema.minimum || value > schema.maximum)) throw new Error(`${key} must be an integer from ${schema.minimum} to ${schema.maximum}.`);
  }
  for (const key of required) if (!args[key]?.trim?.()) throw new Error(`${name} needs "${key}".`);
  return args;
}

/** Raised when a name fits several symbols or none; the message is the answer. */
class SymbolChoice extends Error {}

export class CompactTools {
  constructor(engine) { this.engine = engine; }

  /** `data`, when given, receives the answer as plain objects. */
  async call(name, args, { signal, data } = {}) {
    if (name === 'review') return this.review(args);
    if (name === 'changes') return this.changes(args);
    const index = await this.engine.refresh({ signal });
    // A route, or a variable, column or event that is not a symbol as well.
    if (args.symbol && /^(?:[A-Z]+\s+)?\/\S/.test(args.symbol.trim())) { const found = explainName(index, args.symbol); if (found) return found; }
    try { return await this[name](index, args, data); }
    catch (error) {
      if (!(error instanceof SymbolChoice)) throw error;
      if (!error.unknown) return error.message;
      const found = explainName(index, args.symbol);
      if (found) return found;
      const places = mentions(linksOf(index), args.symbol.trim());
      return `${error.message}${places.length ? `\nThe word is in the text of: ${places.slice(0, 8).map(item => `${item.file}:${item.line}`).join(', ')}${places.length > 8 ? ` +${places.length - 8}` : ''}` : ''}`;
    }
  }

  // -- naming ---------------------------------------------------------------

  label(index, id) {
    const symbol = index.symbols.get(id);
    if (!symbol) return '(unknown)';
    return symbol.kind === 'module' ? '(top level)' : symbol.qualifiedName;
  }

  at(symbol) { return `${symbol.file}:${symbol.startLine}`; }

  isTest(index, file) { return ['test', 'fixture'].includes(index.snapshot.entries.get(file)?.primary); }

  /** Find the one symbol a name refers to, or explain the choice. */
  resolve(index, text) {
    const wanted = text.trim().replace(/\(\)$/, '').replace(/^\.\//, '');
    if (index.symbols.has(wanted)) return index.symbols.get(wanted);
    let name = wanted;
    let file = null;
    const located = /^(.+?\.\w+):{1,2}#?(.+)$/.exec(wanted) ?? /^(.+\.\w+)#(.+)$/.exec(wanted);
    if (located) {
      const files = [...index.fileSymbols.keys()].filter(path => path === located[1] || path.endsWith(`/${located[1]}`));
      if (files.length) { file = new Set(files); name = located[2]; }
    }
    if (file && /^\d+$/.test(name)) {
      if (file.size > 1) throw new SymbolChoice(`${located[1]} matches ${file.size} files: ${[...file].slice(0, 8).join(', ')}. Give the full path.`);
      return index.enclosingSymbol([...file][0], Number(name));
    }
    const normal = name.replace(/::|#|->/g, '.').replace(/\.(?:prototype)\./, '.');
    const last = normal.split('.').at(-1);
    const usable = symbol => symbol.kind !== 'module' && symbol.kind !== 'impl' && (!file || file.has(symbol.file));
    const all = [...index.symbols.values()].filter(usable);
    let found = all.filter(symbol => symbol.qualifiedName === normal || (symbol.name === normal));
    if (!found.length) found = all.filter(symbol => symbol.qualifiedName.endsWith(`.${normal}`));
    if (!found.length && normal.includes('.')) {
      // Class.method where the method is inherited, or the class is written with its module.
      const owner = normal.split('.').at(-2);
      const classes = all.filter(symbol => TYPE_KINDS.has(symbol.kind) && symbol.name === owner);
      found = classes.map(cls => this.inheritedMember(index, cls.id, last)).filter(Boolean);
      if (!found.length) found = all.filter(symbol => symbol.name === last && symbol.file.replace(/\.\w+$/, '').replace(/\//g, '.').endsWith(normal.split('.').slice(0, -1).join('.')));
    }
    if (!found.length && /^(?:constructor|__init__|new)$/.test(last)) found = all.filter(symbol => symbol.kind === 'constructor' && symbol.qualifiedName.startsWith(normal.split('.').slice(0, -1).join('.')));
    if (!found.length) {
      const lower = normal.toLowerCase();
      const near = this.search(index, { query: normal.replace(/[._]/g, ' '), limit: 8 }).map(item => item.symbol);
      const caseless = all.filter(symbol => symbol.qualifiedName.toLowerCase() === lower || symbol.name.toLowerCase() === lower);
      if (caseless.length === 1) return caseless[0];
      const options = [...new Set([...caseless, ...near])].slice(0, 8);
      throw Object.assign(new SymbolChoice(`No symbol named "${text}".${options.length ? ` Closest:\n${options.map(symbol => `  ${symbol.qualifiedName}  ${symbol.kind}  ${this.at(symbol)}`).join('\n')}` : ' Try outline with a query.'}`), { unknown: true });
    }
    found = [...new Set(found)];
    // Tests, getter/setter pairs and declarations beside their implementation do not make a name ambiguous.
    const production = found.filter(symbol => !this.isTest(index, symbol.file));
    if (production.length) found = production;
    if (found.length > 1) { const callable = found.filter(symbol => CALLABLE_KINDS.has(symbol.kind) || TYPE_KINDS.has(symbol.kind)); if (callable.length) found = callable; }
    if (found.length > 1 && found.every(symbol => symbol.file === found[0].file && symbol.qualifiedName === found[0].qualifiedName)) return found.find(symbol => symbol.kind === 'getter') ?? found.find(symbol => symbol.kind !== 'method-signature') ?? found[0];
    if (found.length > 1) {
      const exact = found.filter(symbol => symbol.qualifiedName === normal);
      if (exact.length === 1 && normal.includes('.')) return exact[0];
      const weight = symbol => index.incoming(symbol.id).length;
      const ranked = found.map(symbol => [weight(symbol), symbol]).sort((a, b) => b[0] - a[0]);
      throw new SymbolChoice(`"${text}" names ${found.length} symbols. Ask again with one of:\n${ranked.slice(0, 15).map(([sites, symbol]) => `  ${symbol.file}:${symbol.qualifiedName}  (${symbol.kind}, line ${symbol.startLine}, ${plural(sites, 'call site')})`).join('\n')}${ranked.length > 15 ? `\n  … ${ranked.length - 15} more` : ''}`);
    }
    return found[0];
  }

  inheritedMember(index, classId, name, seen = new Set()) {
    if (seen.has(classId)) return null;
    seen.add(classId);
    for (const id of index.children.get(classId) ?? []) if (index.symbols.get(id).name === name) return index.symbols.get(id);
    for (const edge of index.supertypes.get(classId) ?? []) { const found = edge.to && this.inheritedMember(index, edge.to, name, seen); if (found) return found; }
    return null;
  }

  /** The class whose members matter when a class is traced: its constructor stands for it. */
  callTarget(index, symbol) { return symbol.kind === 'class' ? index.ownConstructor(symbol.id) ?? symbol.id : symbol.id; }

  /** Report a named closure under the function that owns it: the closure is not callable from outside. */
  visible(index, id) {
    let symbol = index.symbols.get(id);
    const inside = [];
    for (;;) {
      const parent = index.symbols.get(symbol?.container);
      if (!parent || !CALLABLE_KINDS.has(parent.kind) || !CALLABLE_KINDS.has(symbol.kind)) break;
      inside.unshift(symbol.name);
      symbol = parent;
    }
    return { id: symbol?.id ?? id, inside: inside.join('.') };
  }

  unresolvedNamesakes(index, symbol) {
    if (!CALLABLE_KINDS.has(symbol.kind)) return [];
    return (index.unresolvedByMember.get(symbol.name) ?? []).map(ref => ({ file: ref.file, line: index.call(ref).line, callee: index.call(ref).name })).filter(site => !this.isTest(index, site.file));
  }

  // -- trace ----------------------------------------------------------------

  async trace(index, { symbol: text, direction = 'callers', depth = 1, to, without, path: prefix, tests = false }, data = {}) {
    const symbol = this.resolve(index, text);
    if (without) {
      const related = [...(index.superMembers.get(symbol.id) ?? []), ...(index.implementations.get(symbol.id) ?? []), ...(index.overrides.get(symbol.id) ?? [])];
      const preview = withoutParameter(index, symbol, without.trim(), index.incoming(this.callTarget(index, symbol)).filter(site => site.line), { implementations: related.map(id => `${this.label(index, id)} ${this.at(index.symbols.get(id))}`), values: index.valueReferences(symbol.id) });
      Object.assign(data, preview.data);
      const unknown = this.unresolvedNamesakes(index, symbol);
      return `${preview.text}${unknown.length ? `\n${plural(unknown.length, 'call')} to a "${symbol.name}" on a value of unknown type: ${unknown.slice(0, 8).map(site => `${site.file}:${site.line}`).join(', ')}` : ''}`;
    }
    if (to) return this.route(index, symbol, this.resolve(index, to));
    const start = this.callTarget(index, symbol);
    const callers = direction === 'callers';
    /** visible id → { depth, certain, sites: Map(file line → inside), via } */
    const rows = new Map();
    const reached = new Map([[start, { depth: 0, certain: true }]]);
    const outside = new Map();
    let frontier = [start];
    if (!callers && symbol.kind === 'class' && start === symbol.id) frontier = [start];
    for (let level = 1; level <= depth && frontier.length; level++) {
      const next = [];
      for (const id of frontier) {
        const parent = reached.get(id);
        // Handed over as a value (a callback, a handler): whoever does that decides whether it runs.
        const handed = callers ? index.valueReferences(id).filter(use => use.from !== id).map(use => ({ ...use, resolution: RESOLUTION.POSSIBLE, value: true })) : [];
        for (const site of callers ? [...index.incoming(id), ...handed] : index.outgoing(id)) {
          const other = callers ? site.from : site.to;
          if (!other) { const kind = site.resolution === RESOLUTION.EXTERNAL ? 'external' : 'unresolved'; if (level === 1) { if (!outside.has(kind)) outside.set(kind, new Map()); const names = outside.get(kind); const name = cut(site.callee.replace(/\s+/g, ' '), 48); names.set(name, [...(names.get(name) ?? []), site.line]); } continue; }
          const certain = parent.certain && site.resolution === RESOLUTION.RESOLVED;
          const targets = callers ? [other, ...index.enclosingRunners(other)] : [other];
          for (const target of targets) {
            const known = reached.get(target);
            if (!known) { reached.set(target, { depth: level, certain }); next.push(target); }
            else if (known.depth === level && certain && !known.certain) known.certain = true;
          }
          const seen = this.visible(index, other);
          if (seen.id === start || (callers && other === start)) continue;
          const row = rows.get(seen.id);
          const place = callers ? { line: site.line, inside: seen.inside, value: site.value } : { line: site.line, inside: site.inside };
          const via = this.visible(index, id).id;
          if (!row) rows.set(seen.id, { depth: level, certain, via, places: [place], kind: site.kind });
          else if (row.depth === level) { row.certain ||= certain; if (row.via === via) row.places.push(place); }
        }
      }
      frontier = next;
    }
    const entries = [...rows].map(([id, row]) => ({ id, symbol: index.symbols.get(id), ...row })).filter(row => row.symbol);
    const isTest = row => this.isTest(index, row.symbol.file);
    const testRows = entries.filter(isTest);
    let shown = tests ? entries : entries.filter(row => !isTest(row));
    const hiddenByPath = prefix ? shown.length : 0;
    if (prefix) shown = shown.filter(row => row.symbol.file === prefix || row.symbol.file.startsWith(prefix.replace(/\/?$/, '/')));
    const out = [];
    const levels = Array.from({ length: depth }, (_, i) => shown.filter(row => row.depth === i + 1).length);
    out.push(`${symbol.qualifiedName} (${symbol.kind}) ${this.at(symbol)}`);
    const noun = callers ? 'caller' : 'callee';
    const sites = shown.reduce((sum, row) => sum + new Set(row.places.map(place => place.line)).size, 0);
    out.push(`${plural(shown.length, noun)}${depth > 1 ? ` within ${depth} levels (${levels.map((count, i) => `L${i + 1}: ${count}`).join(', ')})` : callers ? `, ${plural(sites, 'call site')}` : ''}${prefix ? ` under ${prefix} (${hiddenByPath} in all)` : ''}${!tests && testRows.length ? `; plus ${testRows.length} in ${plural(new Set(testRows.map(row => row.symbol.file)).size, 'test file')} (tests: true lists them)` : ''}`);
    this.#rows(index, shown, { callers, depth, start, out });
    if (callers) {
      const reach = testReach(index);
      const untested = shown.filter(row => !isTest(row) && row.symbol.kind !== 'module' && !reach.has(row.id));
      // Say WHICH test reaches it, not only which callers none does: silence
      // read as "not covered" to a model asking about a function an e2e
      // drives five levels up (Lampcode's seedNewSandbox, 2026-12-31).
      if (reach.has(symbol.id)) {
        const near = nearestTest(index, symbol.id);
        if (near) {
          const names = near.path.map(id => index.symbols.get(id)?.qualifiedName ?? '?');
          const shownPath = names.length > 6 ? [...names.slice(0, 2), '…', ...names.slice(-3)] : names;
          out.push(`\nReached by a test: ${near.file} (${plural(near.path.length - 1, 'level')}: ${shownPath.join(' → ')})${near.otherFiles.length ? `; also ${near.otherFiles.slice(0, 4).join(', ')}${near.otherFiles.length > 4 ? ' and more' : ''}` : ''}. Whether that test checks this behaviour is for its assertions to say.`);
          data.reachedBy = { file: near.file, path: names, otherFiles: near.otherFiles };
        }
      }
      if (!reach.has(symbol.id) || untested.length) out.push(`\nNo test reaches: ${this.#list([...(reach.has(symbol.id) ? [] : [symbol]), ...untested.map(row => row.symbol)].map(item => `${item.qualifiedName} ${this.at(item)}`), 12)}`);
      const starts = await this.#starts(index, symbol, shown);
      if (starts.length) out.push(`\nServes: ${this.#list(starts, 15)}`);
      Object.assign(data, { untested: [...(reach.has(symbol.id) ? [] : [symbol]), ...untested.map(row => row.symbol)].map(item => ({ name: item.qualifiedName, file: item.file, line: item.startLine })), serves: starts });
      const implementers = [...(index.implementations.get(symbol.id) ?? []), ...(index.overrides.get(symbol.id) ?? [])];
      if (implementers.length) out.push(`\nImplemented or overridden by: ${implementers.slice(0, 12).map(id => `${this.label(index, id)} ${this.at(index.symbols.get(id))}`).join('; ')}${implementers.length > 12 ? ` +${implementers.length - 12}` : ''}`);
      const unknown = this.unresolvedNamesakes(index, symbol);
      out.push(unknown.length
        ? `\nNot resolved: ${plural(unknown.length, 'other call')} to something named "${symbol.name}" on a value of unknown type: ${unknown.slice(0, 10).map(site => `${site.file}:${site.line}`).join(', ')}${unknown.length > 10 ? ` +${unknown.length - 10}` : ''}`
        : `\nNo unresolved call to a "${symbol.name}" remains in the indexed non-test code.`);
      // A gap at one level hides everything above it: say where the deeper levels may be short.
      const gaps = new Map();
      for (const row of depth > 1 ? entries : []) if (row.depth < depth && !isTest(row) && row.symbol.name !== symbol.name && !gaps.has(row.symbol.name)) { const count = this.unresolvedNamesakes(index, row.symbol).length; if (count) gaps.set(row.symbol.name, count); }
      if (gaps.size) { const list = [...gaps].sort((a, b) => b[1] - a[1]); out.push(`L2 and deeper may be incomplete: unresolved calls to ${list.slice(0, 6).map(([name, count]) => `.${name} ×${count}`).join(', ')}${list.length > 6 ? ` +${list.length - 6} names` : ''}, on values of unknown type.`); }
      const hidden = hiddenCallers(index, symbol);
      if (hidden.length) out.push(`Not in this list: ${hidden.join('; ')}.`);
      if (!shown.length) { const missing = notIndexed(index); if (missing) out.push(missing); }
    } else {
      for (const [kind, names] of outside) { const list = [...names]; out.push(`\n${kind === 'external' ? 'Library calls' : 'Unresolved'}: ${list.slice(0, 25).map(([name, lines]) => (kind === 'external' ? name : `${name} ${lineList(lines, 3)}`)).join(', ')}${list.length > 25 ? ` +${list.length - 25}` : ''}`); }
    }
    if (shown.some(row => !row.certain)) out.push('? = not certain: through an interface or base method, or handed over as a value ("as value").');
    const describe = row => ({ name: this.label(index, row.id), file: row.symbol.file, line: row.symbol.startLine, depth: row.depth, certain: row.certain, via: this.label(index, row.via), sites: [...new Set(row.places.map(place => place.line))] });
    Object.assign(data, { symbol: { name: symbol.qualifiedName, kind: symbol.kind, file: symbol.file, line: symbol.startLine }, direction, depth, [callers ? 'callers' : 'callees']: shown.map(describe), tests: [...new Set(testRows.map(row => row.symbol.file))] });
    return out.join('\n');
  }

  #rows(index, rows, { callers, depth, start, out }) {
    rows.sort((a, b) => a.symbol.file.localeCompare(b.symbol.file) || a.depth - b.depth || a.symbol.startLine - b.symbol.startLine);
    const listed = rows.length > MAX_ROWS ? [...rows].sort((a, b) => a.depth - b.depth).slice(0, MAX_ROWS).sort((a, b) => a.symbol.file.localeCompare(b.symbol.file) || a.depth - b.depth) : rows;
    let file = null;
    for (const row of listed) {
      if (row.symbol.file !== file) { file = row.symbol.file; out.push(`\n${file}`); }
      const inside = [...new Set(row.places.map(place => place.inside).filter(Boolean))];
      const name = this.label(index, row.id);
      const where = callers ? lineList(row.places.map(place => place.line)) : `:${row.symbol.startLine}`;
      const via = row.via !== start ? `${callers ? ' → ' : ' ← '}${this.label(index, row.via)}` : callers ? '' : `  called ${lineList(row.places.map(place => place.line), 4)}`;
      const how = { get: ' (reads)', set: ' (assigns)', jsx: ' (renders)', decorator: ' (decorator)' }[row.kind] ?? '';
      out.push(`  ${depth > 1 ? `L${row.depth} ` : ''}${row.certain ? '' : '?'}${name} ${where}${how}${callers && row.places.every(place => place.value) ? ' (as value)' : ''}${callers && inside.length ? ` (in ${inside.slice(0, 2).join(', ')})` : ''}${via}`);
    }
    if (listed.length < rows.length) {
      const rest = rows.filter(row => !listed.includes(row));
      const byDir = new Map();
      for (const row of rest) { const dir = row.symbol.file.split('/').slice(0, 3).join('/'); byDir.set(dir, (byDir.get(dir) ?? 0) + 1); }
      out.push(`\n${rest.length} more, not listed: ${[...byDir].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([dir, count]) => `${dir} (${count})`).join(', ')}. Pass path to list one of them.`);
    }
  }

  /** Shortest call path from one symbol to another. */
  route(index, from, to) {
    const goal = new Set([to.id, this.callTarget(index, to)]);
    const search = certainOnly => {
      const start = this.callTarget(index, from);
      const back = new Map([[start, null]]);
      let frontier = from.kind === 'class' ? [start, ...(index.children.get(from.id) ?? [])] : [start];
      for (const id of frontier) back.set(id, null);
      while (frontier.length && back.size < 50_000) {
        const next = [];
        for (const id of frontier) for (const site of index.outgoing(id)) {
          if (!site.to || back.has(site.to) || (certainOnly && site.resolution !== RESOLUTION.RESOLVED)) continue;
          back.set(site.to, { id, site });
          if (goal.has(site.to)) return { end: site.to, back };
          next.push(site.to);
        }
        frontier = next;
      }
      return null;
    };
    const found = search(true) ?? search(false);
    if (!found) return `No call path from ${from.qualifiedName} (${this.at(from)}) to ${to.qualifiedName} (${this.at(to)}) in resolved calls. A path through callbacks, events, dependency injection or an unresolved receiver would not be seen; trace the callers of ${to.name} to see what does reach it.`;
    const steps = [];
    for (let id = found.end; id; id = found.back.get(id)?.id) steps.unshift({ id, step: found.back.get(id) });
    const out = [`${from.qualifiedName} reaches ${to.qualifiedName} in ${plural(steps.length - 1, 'call')} (shortest path):`];
    for (const { id, step } of steps) {
      const symbol = index.symbols.get(id);
      const source = step ? (index.snapshot.contents[step.site.file] ?? '').split('\n')[step.site.line - 1]?.trim() : null;
      if (step) out.push(`     ${step.site.resolution === RESOLUTION.RESOLVED ? '' : '? '}line ${step.site.line}: ${cut(source ?? '', 110)}`);
      out.push(`  ${this.label(index, id)}  ${this.at(symbol)}`);
    }
    return out.join('\n');
  }

  // -- explain --------------------------------------------------------------

  async explain(index, { symbol: text, source = true }, data = {}) {
    const symbol = this.resolve(index, text);
    if (symbol.kind === 'module') return this.outline(index, { path: symbol.file });
    await this.trace(index, { symbol: text }, data);
    const out = [];
    const container = index.symbols.get(symbol.container);
    out.push(`${symbol.qualifiedName} — ${symbol.exported ? 'exported ' : ''}${symbol.async ? 'async ' : ''}${symbol.kind}${container && container.kind !== 'module' ? ` of ${container.kind} ${container.name}` : ''}, ${symbol.file}:${symbol.startLine}-${symbol.endLine}`);
    const isClass = TYPE_KINDS.has(symbol.kind);
    const members = (index.children.get(symbol.id) ?? []).map(id => index.symbols.get(id));
    const lines = (index.snapshot.contents[symbol.file] ?? '').split('\n');
    if (source) {
      const long = symbol.endLine - symbol.startLine + 1 > (isClass ? 60 : MAX_SOURCE_LINES);
      let start = symbol.startLine;
      while (start > 1 && symbol.startLine - start < 15 && /^\s*(?:\/\*\*|\*|\/\/|#|@|\/\/\/)/.test(lines[start - 2] ?? '')) start--;
      if (isClass && long) out.push(`\n${this.members(index, members)}`);
      else {
        const end = Math.min(symbol.endLine, symbol.startLine + MAX_SOURCE_LINES - 1);
        out.push('', ...lines.slice(start - 1, end).map((line, i) => `${start + i}  ${line}`));
        if (end < symbol.endLine) out.push(`… ${symbol.endLine - end} more lines: read ${symbol.file} from line ${end + 1}`);
      }
    } else if (isClass) out.push(`\n${this.members(index, members)}`);
    else if (symbol.signature) out.push(symbol.signature);

    const supers = (index.supertypes.get(symbol.id) ?? []).map(edge => { const target = index.symbols.get(edge.to); return `${edge.kind} ${target ? `${target.name} ${this.at(target)}` : `${edge.name} (library)`}`; });
    if (supers.length) out.push(`\n${supers.join('; ')}`);
    const subs = [...new Set((index.subtypes.get(symbol.id) ?? []).map(edge => edge.from))].map(id => index.symbols.get(id)).filter(Boolean);
    if (subs.length) out.push(`\nSubtypes: ${this.#list(subs.map(item => `${item.name} ${this.at(item)}`), 15)}`);
    const above = (index.superMembers.get(symbol.id) ?? []).map(id => index.symbols.get(id));
    if (above.length) out.push(`\nImplements or overrides: ${this.#list(above.map(item => `${item.qualifiedName} ${this.at(item)}`), 6)}`);
    const below = [...new Set([...(index.implementations.get(symbol.id) ?? []), ...(index.overrides.get(symbol.id) ?? [])])].map(id => index.symbols.get(id));
    if (below.length) out.push(`\nImplemented or overridden by: ${this.#list(below.map(item => `${item.qualifiedName} ${this.at(item)}`), 12)}`);

    if (!isClass || symbol.kind === 'class') {
      const callers = new Map();
      const tests = new Map();
      for (const site of index.incoming(this.callTarget(index, symbol))) {
        const seen = this.visible(index, site.from);
        if (this.isTest(index, site.file)) { tests.set(site.file, (tests.get(site.file) ?? 0) + 1); continue; }
        const key = seen.id;
        if (!callers.has(key)) callers.set(key, { lines: [], certain: false });
        const entry = callers.get(key);
        entry.lines.push(site.line);
        entry.certain ||= site.resolution === RESOLUTION.RESOLVED;
      }
      const list = [...callers].map(([id, entry]) => `${entry.certain ? '' : '?'}${this.label(index, id)} ${index.symbols.get(id).file}${lineList(entry.lines, 3)}`);
      const unknown = this.unresolvedNamesakes(index, symbol);
      out.push(`\n${symbol.kind === 'class' ? 'Constructed by' : 'Called by'} (${callers.size}): ${list.length ? this.#list(list, 25, '\n  ') : 'nothing in non-test code'}${unknown.length ? `\n  + ${plural(unknown.length, 'unresolved call')} to a "${symbol.name}": ${unknown.slice(0, 5).map(site => `${site.file}:${site.line}`).join(', ')}` : ''}`);
      const values = index.valueReferences(symbol.id).filter(use => !this.isTest(index, use.file));
      if (values.length) out.push(`\nPassed as a value: ${this.#list(values.map(use => `${use.file}:${use.line}`), 10)}`);
      const hidden = hiddenCallers(index, symbol);
      if (hidden.length) out.push(`\nNot in this list: ${hidden.join('; ')}`);
      if (tests.size) out.push(`\nTests: ${this.#list([...tests].sort((a, b) => b[1] - a[1]).map(([file, count]) => `${file} (${count})`), 8)}`);
      else out.push(this.#indirectTests(index, symbol));
    }
    const executed = await this.#executed(index, symbol);
    if (executed) out.push(executed);
    if (/^[A-Z][A-Z0-9_]{2,}$/.test(symbol.name)) { const variable = linksOf(index).named('env', symbol.name); if (variable.use.length) out.push(`\n${explainName(index, symbol.name)}`); }
    const linked = linkNotes(index, symbol.file, symbol.startLine - 6, symbol.endLine);
    if (linked.length) out.push(`\nLinked by name: ${this.#list(linked, 10, '\n  ')}`);
    if (CALLABLE_KINDS.has(symbol.kind)) {
      const calls = new Map();
      const external = new Set();
      const unresolved = new Set();
      for (const site of index.outgoing(symbol.id)) {
        if (!site.to) { (site.resolution === RESOLUTION.EXTERNAL ? external : unresolved).add(cut(site.callee.replace(/\s+/g, ' '), 40)); continue; }
        if (site.to === symbol.id || this.visible(index, site.to).id === symbol.id) continue;
        if (!calls.has(site.to) || site.resolution === RESOLUTION.RESOLVED) calls.set(site.to, site.resolution === RESOLUTION.RESOLVED);
      }
      if (calls.size) out.push(`\nCalls (${calls.size}): ${this.#list([...calls].sort((a, b) => Number(b[1]) - Number(a[1])).map(([id, certain]) => `${certain ? '' : '?'}${this.label(index, id)} ${this.at(index.symbols.get(id))}`), 30, '\n  ')}`);
      if (external.size) out.push(`\nLibrary calls: ${this.#list([...external], 15)}`);
      if (unresolved.size) out.push(`\nUnresolved calls: ${this.#list([...unresolved], 10)}`);
    }
    const { git } = index.snapshot;
    if (git.available && git.head) {
      const { lines: byLine, commits } = await historyOf(index.snapshot.root, symbol.file, symbol.startLine, symbol.endLine, { dirty: git.dirtyPaths.includes(symbol.file) });
      if (commits.length) out.push(`\n${byLine ? 'Last changed by' : 'Last commits to the file'}: ${this.#list(commits.slice(0, 3).map(item => `${item.date} ${item.hash} ${cut(item.subject, 110)}${item.why ? ` — ${cut(item.why, 180)}` : ''}`), 3, '\n  ')}`);
    }
    return out.filter(Boolean).join('\n');
  }

  /** Tests that reach a symbol through other code, or through the route or event it answers. */
  #indirectTests(index, symbol) {
    const found = new Map();
    const links = linksOf(index);
    const requested = owner => { for (const end of links.ends(owner.file)) if (end.line >= owner.startLine - 6 && end.line <= owner.endLine) for (const use of links.testsOf(end)) if (!found.has(use.file)) found.set(use.file, `through ${end.kind === 'http' ? `${end.method ?? ''} ${end.text}`.trim() : `"${end.key}"`}`); };
    requested(symbol);
    const seen = new Set([this.callTarget(index, symbol)]);
    let frontier = [...seen];
    for (let level = 0; level < 5 && frontier.length && seen.size < 600; level++) {
      const next = [];
      for (const id of frontier) for (const site of [...index.incoming(id), ...index.valueReferences(id)]) {
        if (this.isTest(index, site.file)) { if (!found.has(site.file)) found.set(site.file, `through ${this.label(index, id)}`); continue; }
        if (site.from && !seen.has(site.from)) { seen.add(site.from); next.push(site.from); const owner = index.symbols.get(site.from); if (owner && owner.kind !== 'module') requested(owner); }
      }
      frontier = next;
    }
    return found.size ? `\nTests, indirectly: ${this.#list([...found].map(([file, how]) => `${file} (${how})`), 6)}` : '\nTests: none found';
  }

  /** Which lines the project's last test run executed, where its report is newer than the file. */
  async #executed(index, symbol) {
    if (!CALLABLE_KINDS.has(symbol.kind) || !index.snapshot.git.available) return '';
    const report = await lastCoverage(index.snapshot.root);
    const modified = Number(index.snapshot.entries.get(symbol.file)?.stat?.split(':')[1] ?? Infinity);
    const missed = report && report.at >= modified ? report.missed(symbol.file) : null;
    if (!missed) return '';
    const own = missed.filter(line => line >= symbol.startLine && line <= symbol.endLine);
    return `\nLast test run (${report.name}): ${own.length ? `did not execute lines ${own.slice(0, 15).join(', ')}${own.length > 15 ? ` +${own.length - 15}` : ''}` : 'every line executed'}`;
  }

  #list(items, max, separator = null) {
    const shown = items.slice(0, max);
    const rest = items.length > max ? `${separator ?? ', '}+${items.length - max} more` : '';
    return separator ? `${separator}${shown.join(separator)}${rest}` : `${shown.join(', ')}${rest}`;
  }

  members(index, members) {
    return members.filter(item => item.kind !== 'impl').map(item => `  ${item.startLine}  ${item.kind === 'field' || item.kind === 'variable' ? '' : `${item.kind} `}${brief(item, 130)}`).join('\n') || '  (no members)';
  }

  // -- unused ----
  async unused(index, { path: prefix, all = false }, data = {}) {
    const clean = prefix?.trim().replace(/^\.\/|\/$/g, '') || undefined;
    const found = await findUnused(index, { path: clean === '.' ? undefined : clean });
    Object.assign(data, found);
    const max = all ? 400 : 40;
    const list = (title, rows, format) => {
      if (!rows.length) return [];
      const lines = [`\n${title} (${rows.length}):`];
      let file = null;
      for (const row of rows.slice(0, max)) {
        if (row.name && row.file !== file) { file = row.file; lines.push(`  ${file}`); }
        lines.push(format(row));
      }
      if (rows.length > max) lines.push(`  +${rows.length - max} more${all ? '' : '. Pass path, or all: true'}`);
      return lines;
    };
    const item = row => `    :${row.line} ${row.name} (${row.kind}${row.exported ? ', exported' : ''})${row.onlyUsedBy ? ` - only used by ${row.onlyUsedBy.join(', ')}, ${row.confidence === 'resolved' ? 'unused as well' : 'which may be unused'}` : ''}${row.why ? ` - ${row.why}` : ''}${row.tests?.length ? ` - ${row.tests[0]}` : ''}`;
    const files = row => `  ${row.file}${row.tests ? ` - only ${plural(row.tests, 'test file')}` : ''}${row.why ? ` - ${row.why}` : ''}`;
    const sure = rows => rows.filter(row => row.confidence === 'resolved');
    const maybe = rows => rows.filter(row => row.confidence !== 'resolved');
    const out = [`${plural(found.checked.symbols, 'symbol')} checked${clean ? ` under ${clean}` : ''}; references searched in ${plural(found.checked.files, 'code file')}.`,
      ...list('No reference', sure(found.none), item), ...list('Files nothing imports', sure(found.files), files), ...list('Only tests use', sure(found.testsOnly), item),
      ...list('Maybe unused: something the index cannot follow may reach it', [...maybe(found.none), ...maybe(found.testsOnly)], item), ...list('Files that only a computed import may load', maybe(found.files), files)];
    if (all) out.push(...list('Used only in their own file: alive, the export is not needed', found.ownFile, item));
    else if (found.ownFile.length) out.push(`\n${plural(found.ownFile.length, 'export')} used only in ${found.ownFile.length === 1 ? 'its' : 'their'} own file: alive, only the \`export\` is not needed. all: true lists them.`);
    if (out.length === 1) out.push('Nothing unused found.');
    const missing = notIndexed(index);
    out.push(`\nUse from outside this repository is not visible here.${missing ? ` ${missing}` : ''}`);
    return out.join('\n');
  }

  /** Routes, commands and program entries among what was reached. */
  async #starts(index, symbol, rows) {
    const out = new Set();
    const entries = await entryFiles(index);
    const near = (file, line) => { const end = routeAround(index, file, line); if (end) out.add(`${routeName(end)} (${file}:${end.line})`); return Boolean(end); };
    for (const row of [{ symbol, id: symbol.id, places: [] }, ...rows]) {
      const { file, startLine, kind } = row.symbol;
      const reason = entries.get(file);
      let found = false;
      for (const place of row.places) found = near(file, place.line) || found;
      if (kind !== 'module') { for (const use of index.valueReferences(row.id)) found = near(use.file, use.line) || found; found = near(file, startLine) || found; }
      if (!found && reason && (kind === 'module' || /convention|file route/.test(reason)) && !this.isTest(index, file)) out.add(`${file} (${reason})`);
    }
    return [...out];
  }

  // -- outline --------------------------------------------------------------

  search(index, { query, path: prefix, limit = 25 }) {
    const split = text => text.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z\d]+/).filter(Boolean);
    const words = [...new Set(split(query))];
    if (!words.length) return [];
    const whole = query.trim().toLowerCase().replace(/\s+/g, '');
    const stem = word => word.replace(/(?:ing|ed|er|ion|s)$/, '');
    const documents = [];
    const frequency = new Map(words.map(word => [word, 0]));
    for (const symbol of index.symbols.values()) {
      if (symbol.kind === 'module' || symbol.kind === 'impl') continue;
      if (prefix && !(symbol.file === prefix || symbol.file.startsWith(prefix.replace(/\/?$/, '/')))) continue;
      const name = split(symbol.name);
      const rest = new Set([...split(symbol.qualifiedName), ...split(symbol.file)]);
      const signature = (symbol.signature ?? '').toLowerCase();
      const hits = words.map(word => {
        const root = stem(word);
        if (name.includes(word)) return 3;
        if (root.length > 2 && name.some(part => part.startsWith(root))) return 2.4;
        if (rest.has(word) || (root.length > 2 && [...rest].some(part => part.startsWith(root)))) return 1.2;
        return signature.includes(word) ? 0.8 : 0;
      });
      if (!hits.some(Boolean)) continue;
      hits.forEach((hit, i) => { if (hit) frequency.set(words[i], frequency.get(words[i]) + 1); });
      documents.push({ symbol, hits, nameLength: name.length });
    }
    const total = index.symbols.size;
    const rarity = words.map(word => Math.log(1 + total / (1 + frequency.get(word))));
    for (const item of documents) {
      item.score = item.hits.reduce((sum, hit, i) => sum + hit * rarity[i], 0) * (item.hits.filter(Boolean).length / words.length);
      const plain = item.symbol.name.toLowerCase();
      if (plain === whole || item.symbol.qualifiedName.toLowerCase() === query.trim().toLowerCase()) item.score *= 4;
      else item.score *= 1 + 0.3 / item.nameLength;
      if (this.isTest(index, item.symbol.file)) item.score *= 0.3;
      if (item.symbol.kind === 'field' || item.symbol.kind === 'variable') item.score *= 0.6;
      item.score *= 1 + Math.min(0.25, (index.callsIn.get(item.symbol.id)?.length ?? 0) / 80);
    }
    return documents.sort((a, b) => b.score - a.score || this.at(a.symbol).localeCompare(this.at(b.symbol))).slice(0, limit);
  }

  outline(index, { path: target, query }) {
    const prefix = target?.trim().replace(/^\.?\//, '').replace(/\/$/, '') || null;
    if (query) {
      const found = this.search(index, { query, path: prefix, limit: 25 });
      if (!found.length) return `No symbol matches "${query}"${prefix ? ` under ${prefix}` : ''}. The index holds code symbols only; search strings, comments and config with text search.`;
      return found.map(({ symbol }) => `${this.at(symbol)}  ${symbol.kind} ${symbol.qualifiedName}${symbol.signature && CALLABLE_KINDS.has(symbol.kind) ? `  ${cut(symbol.signature.slice(Math.max(0, symbol.signature.indexOf('('))).replace(/\s*[{:]\s*$/, ''), 90)}` : ''}`).join('\n');
    }
    if (prefix && index.fileSymbols.has(prefix)) return this.#file(index, prefix);
    if (prefix) {
      const files = [...index.fileSymbols.keys()].filter(file => file.startsWith(`${prefix}/`)).sort();
      if (!files.length) {
        const similar = [...index.fileSymbols.keys()].filter(file => file.endsWith(`/${prefix.split('/').at(-1)}`)).slice(0, 5);
        const inside = [...index.snapshot.entries.keys()].find(file => file.startsWith(`${prefix}/`));
        return whyNotIndexed(index, prefix) ?? (inside ? `Nothing under ${prefix}/ is indexed. ${whyNotIndexed(index, inside)}` : null) ?? `Nothing indexed at "${prefix}".${similar.length ? ` Did you mean ${similar.join(', ')}?` : ''}`;
      }
      return this.#directory(index, prefix, files);
    }
    return this.#repository(index);
  }

  #file(index, file) {
    const ids = index.fileSymbols.get(file);
    const moduleId = ids[0];
    const out = [`${file} (${(index.snapshot.contents[file] ?? '').split('\n').length} lines)`];
    const walk = (parent, depth) => {
      for (const id of index.children.get(parent) ?? []) {
        const symbol = index.symbols.get(id);
        const sites = index.callsIn.get(id)?.length ?? 0;
        if (depth > 1 && (symbol.kind === 'field' || symbol.kind === 'variable')) continue;
        out.push(`${'  '.repeat(depth)}${symbol.startLine}  ${symbol.exported && depth === 0 ? 'export ' : ''}${symbol.kind} ${brief(symbol, 120)}${sites ? `  [${plural(sites, 'call')}]` : ''}`);
        if (out.length < 250) walk(id, depth + 1);
      }
    };
    walk(moduleId, 0);
    const uses = [...new Set((index.importsOut.get(file) ?? []).map(item => item.resolvedFile).filter(Boolean))];
    const users = [...new Set((index.importers.get(file) ?? []).map(item => item.file))].filter(user => !this.isTest(index, user));
    out.push(...linkNotes(index, file).slice(0, 25).map(line => `Linked ${line}`));
    if (uses.length) out.push(`Imports: ${this.#list(uses, 20)}`);
    if (users.length) out.push(`Imported by (${users.length}): ${this.#list(users, 15)}`);
    return out.slice(0, 260).join('\n');
  }

  #directory(index, prefix, files) {
    const production = files.filter(file => !this.isTest(index, file));
    const shown = production.length ? production : files;
    const out = [`${prefix}/ — ${plural(files.length, 'code file')}${production.length && production.length < files.length ? ` (${files.length - production.length} tests not listed)` : ''}`];
    if (shown.length > 80) {
      const groups = new Map();
      for (const file of shown) { const rest = file.slice(prefix.length + 1); const dir = rest.includes('/') ? `${prefix}/${rest.split('/')[0]}/` : '(files here)'; if (!groups.has(dir)) groups.set(dir, []); groups.get(dir).push(file); }
      for (const [dir, list] of groups) out.push(`${dir}  ${plural(list.length, 'file')}: ${this.#exports(index, list, 8)}`);
      return out.join('\n');
    }
    for (const file of shown) out.push(`${file.slice(prefix.length + 1)}: ${this.#exports(index, [file], 14) || '(no exported symbols)'}`);
    return out.join('\n');
  }

  #exports(index, files, max) {
    const symbols = files.flatMap(file => (index.children.get(index.fileSymbols.get(file)[0]) ?? []).map(id => index.symbols.get(id))).filter(symbol => symbol.kind !== 'impl');
    const exported = symbols.filter(symbol => symbol.exported);
    const weight = symbol => (index.callsIn.get(symbol.id)?.length ?? 0) + (index.children.get(symbol.id) ?? []).reduce((sum, id) => sum + (index.callsIn.get(id)?.length ?? 0), 0);
    const list = (exported.length ? exported : symbols).map(symbol => [weight(symbol), symbol]).sort((a, b) => b[0] - a[0]).map(([, symbol]) => symbol.name);
    return `${[...new Set(list)].slice(0, max).join(', ')}${list.length > max ? ` +${list.length - max}` : ''}`;
  }

  #repository(index) {
    const files = [...index.fileSymbols.keys()];
    const production = files.filter(file => !this.isTest(index, file));
    const languages = {};
    for (const symbol of index.symbols.values()) if (symbol.kind === 'module') languages[symbol.language] = (languages[symbol.language] ?? 0) + 1;
    const out = [`${plural(files.length, 'code file')} (${Object.entries(languages).map(([name, count]) => `${name} ${count}`).join(', ')}), ${files.length - production.length} of them tests`];
    if (!files.length) return `No file in an indexed language was found here. ${notIndexed(index)}`;
    const groups = new Map();
    const depth = new Map();
    for (const file of production) {
      const parts = file.split('/');
      const key = parts.length === 1 ? '(root)' : parts.slice(0, Math.min(parts.length - 1, 2)).join('/');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(file);
      depth.set(key, parts.length);
    }
    for (const [dir, list] of [...groups].sort((a, b) => b[1].length - a[1].length).slice(0, 30)) out.push(`${dir}  ${plural(list.length, 'file')}: ${this.#exports(index, list, 6)}`);
    if (groups.size > 30) out.push(`… ${groups.size - 30} smaller directories`);
    const ranked = [...index.symbols.values()].filter(symbol => CALLABLE_KINDS.has(symbol.kind) && !this.isTest(index, symbol.file))
      .map(symbol => [new Set((index.callsIn.get(symbol.id) ?? []).filter(ref => !this.isTest(index, ref.file)).map(ref => ref.file)).size, symbol]).filter(([count]) => count > 2).sort((a, b) => b[0] - a[0]).slice(0, 12);
    if (ranked.length) out.push(`\nMost depended on (files calling it): ${ranked.map(([count, symbol]) => `${symbol.qualifiedName} ${symbol.file} (${count})`).join('; ')}`);
    const missing = notIndexed(index);
    if (missing) out.push(`\n${missing}`);
    const links = linksOf(index);
    const lonely = links.routes.use.filter(use => use.sure && use.parts.length > 1 && !links.partners(use).length).length;
    if (lonely >= 5 && lonely > links.routes.use.filter(use => use.sure).length / 2) out.push(`${lonely} HTTP requests here have no route here. If their server is another checkout, start CausalLoom with --with <its directory> to link them.`);
    return out.join('\n');
  }

  // -- changes --------------------------------------------------------------

  async review({ base, head, path, page }) {
    const { changeSet, index } = await this.engine.changeSet({ base: base ?? (head ? undefined : defaultBase(this.engine.root)), head: head ?? WORKTREE });
    if (!changeSet.summary.files) return `No changes between ${changeSet.comparison.base?.ref ?? 'the base'} and ${changeSet.comparison.head?.ref === WORKTREE ? 'the working tree' : changeSet.comparison.head?.ref}.`;
    return reviewDossier({ engine: this.engine, root: this.engine.root, changeSet, index, view: this, path, page });
  }

  /** The short form: names only, no code. Kept for the command line. */
  async changes({ base, head }) {
    const { changeSet, index } = await this.engine.changeSet({ base: base ?? (head ? undefined : defaultBase(this.engine.root)), head: head ?? WORKTREE });
    const { summary, comparison } = changeSet;
    const out = [];
    if (!summary.files) return `No changes between ${comparison.base?.ref ?? 'the base'} and ${comparison.head?.ref === WORKTREE ? 'the working tree' : comparison.head?.ref}.`;
    out.push(`${comparison.base?.ref ?? 'base'}${comparison.base?.commit ? ` (${comparison.base.commit.slice(0, 8)})` : ''} → ${comparison.head?.ref === WORKTREE ? 'working tree' : comparison.head?.ref}: ${plural(summary.files, 'file')}, +${summary.linesAdded} -${summary.linesDeleted}`);
    const changedFiles = new Set(changeSet.files.map(file => file.path));
    const meaningful = changeSet.symbols.filter(symbol => symbol.status !== 'formatting-only' && symbol.kind !== 'module' && symbol.kind !== 'impl');
    const production = meaningful.filter(symbol => !this.isTest(index, symbol.file ?? symbol.path ?? ''));
    // Locals of a function are part of its body, not changes of their own.
    const functions = new Set(production.filter(symbol => CALLABLE_KINDS.has(symbol.kind)).map(symbol => `${symbol.file}\0${symbol.qualifiedName}`));
    const isLocal = symbol => { const parts = symbol.qualifiedName.split('.'); return parts.some((_, i) => i > 0 && functions.has(`${symbol.file}\0${parts.slice(0, i).join('.')}`)) || CALLABLE_KINDS.has(index.symbols.get(index.symbols.get(symbol.id)?.container)?.kind); };
    const byFile = new Map();
    for (const symbol of production.filter(item => !isLocal(item))) { const file = symbol.file ?? symbol.path; if (!byFile.has(file)) byFile.set(file, []); byFile.get(file).push(symbol); }
    const mark = { added: '+', removed: '-', modified: '~', 'interface-changed': '!', moved: '>' };
    out.push('\nChanged symbols (+ added, - removed, ~ body, ! signature or visibility):');
    let rows = 0;
    for (const [file, symbols] of byFile) {
      if (rows > 120) break;
      out.push(`${file}: ${symbols.slice(0, 25).map(symbol => `${mark[symbol.status] ?? '~'}${symbol.qualifiedName}`).join(', ')}${symbols.length > 25 ? ` +${symbols.length - 25}` : ''}`);
      rows += 1 + symbols.length / 6;
    }
    if (byFile.size === 0) out.push('(none outside tests)');
    const other = changeSet.files.filter(file => !byFile.has(file.path)).map(file => file.path);
    if (other.length) out.push(`Other files: ${this.#list(other, 20)}`);

    const affected = [];
    for (const symbol of production) {
      const current = index.symbols.get(symbol.id);
      if (!current || symbol.status === 'added' || !CALLABLE_KINDS.has(current.kind)) continue;
      const callers = new Map();
      for (const site of index.incoming(current.id)) if (!changedFiles.has(site.file) && !this.isTest(index, site.file)) { const id = this.visible(index, site.from).id; callers.set(id, [...(callers.get(id) ?? []), site.line]); }
      if (callers.size) affected.push({ symbol, current, callers });
    }
    affected.sort((a, b) => Number(b.symbol.status === 'interface-changed') - Number(a.symbol.status === 'interface-changed') || b.callers.size - a.callers.size);
    if (affected.length) {
      out.push('\nCallers in files this change does not touch:');
      for (const { symbol, callers } of affected.slice(0, 20)) out.push(`${mark[symbol.status] ?? '~'}${symbol.qualifiedName} ← ${this.#list([...callers].map(([id, lines]) => `${this.label(index, id)} ${index.symbols.get(id).file}${lineList(lines, 2)}`), symbol.status === 'interface-changed' ? 10 : 4)}`);
      if (affected.length > 20) out.push(`+${affected.length - 20} more changed symbols with outside callers; trace each one.`);
    } else out.push('\nNo resolved caller outside the changed files.');

    const removed = production.filter(symbol => symbol.status === 'removed');
    if (removed.length) {
      const impact = await this.engine.impact(index, changeSet, removed.map(symbol => ({ ...symbol })), { maxDepth: 1 });
      if (impact.danglingReferences.length) out.push(`\nStill referring to removed symbols: ${this.#list(impact.danglingReferences.map(item => `${item.name} ${item.file}:${item.line}${item.kind.startsWith('unresolved') ? ' (by name)' : ''}`), 15)}`);
    }
    try {
      const { fields } = await this.engine.fieldChanges(changeSet);
      const left = fields.filter(field => field.headReferences.total);
      if (left.length) {
        out.push('\nFields removed, renamed or retyped, with references that remain:');
        for (const field of left.slice(0, 12)) out.push(`${field.owner}.${field.oldName}${field.newName && field.newName !== field.oldName ? ` → ${field.newName}` : ` (${field.change})`}: ${this.#list(field.headReferences.items.map(ref => `${ref.file}:${ref.line}${ref.match?.kind === 'name-only' || ref.match?.kind === 'textual-name' ? ' (name only)' : ''}`), 8)}`);
      }
    } catch (error) { out.push(`\nField analysis did not run: ${error.message}`); }
    const async_ = this.engine.asyncChanges(changeSet).results.filter(item => item.classification !== 'likely-equivalent');
    if (async_.length) {
      out.push('\nAsync behaviour changes:');
      for (const item of async_.slice(0, 10)) out.push(`${item.symbol.qualifiedName} ${item.symbol.file}:${item.head?.line ?? item.symbol.lines?.[0] ?? ''} ${item.kind}: ${cut(item.newBehaviour ?? '', 200)}`);
    }
    if (summary.dependencyChanges) out.push(`\nDependencies: ${this.#list(changeSet.dependencies.map(item => `${item.name} ${item.from ?? item.before ?? '(none)'} → ${item.to ?? item.after ?? '(none)'}`), 10)}`);
    return out.join('\n');
  }
}
