/**
 * Engine-backed MCP tools: small, composable, bounded.
 *
 * Every response names the snapshot it was computed from, labels evidence
 * with its class, paginates lists, and refers to further detail through
 * handles (symbol ids `s:…`, change sets `c1`, review units `u1`, findings,
 * hypotheses `h1`) instead of inlining it. Nothing here decides whether a
 * change is acceptable: outputs are inputs to the reviewing model.
 */
import { createHash, randomBytes } from 'node:crypto';
import { WORKTREE } from '../change/git-revisions.mjs';
import { buildContextPacket, DEPTHS, numberedLines } from '../context/packets.mjs';
import { CONCERNS, investigate } from '../investigate/concerns.mjs';
import { EVIDENCE, RESOLUTION } from '../languages/contract.mjs';

export const MAX_RESPONSE_CHARS = 150_000;
export const FINDING_STATUSES = ['candidate', 'supported-by-static-evidence', 'reproduced', 'disproven', 'inconclusive'];
const RELATIONS = ['callers', 'callees', 'implementations', 'supertypes', 'references', 'importers', 'imports', 'transitive_callers'];
const CHANGE_STATUSES = ['added', 'removed', 'modified', 'interface-changed', 'formatting-only', 'moved', 'moved-and-changed'];

const str = (description, maxLength = 1000) => ({ type: 'string', maxLength, description });
const int = (description, minimum, maximum) => ({ type: 'integer', minimum, maximum, description });
const bool = description => ({ type: 'boolean', description });
const ids = (description, maxItems = 50) => ({ type: 'array', items: { type: 'string', maxLength: 200 }, maxItems, description });
const page = (max, def) => ({ limit: int(`Maximum items (default ${def}).`, 1, max), offset: int('Items to skip (default 0).', 0, 100000) });
const changeSetArg = { changeSetId: str('Change set handle from analyze_change (e.g. "c1"). Defaults to the most recent one.', 20) };
const object = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });

export const INTEL_TOOLS = [
  {
    name: 'repository_overview',
    description: "Use when: first, before trusting any relationship in a repository you have not calibrated. Answers: how much can CausalLoom establish here? Returns: snapshot identity, Git state, languages, per-adapter capability (TypeScript is compiler-based; Python and Rust are syntactic), resolution statistics (including property references), semantic server status, and the evidence classes. Uncertainty: statistics describe the index, not correctness. Next: analyze_change for a diff; find_symbols to look something up.",
    inputSchema: object({})
  },
  {
    name: 'find_symbols',
    description: "Use when: you need a symbol id (s:\u2026) for a name you saw in the diff or the source. Answers: where is X declared? Inputs: query (name or qualified name), optional kind, path, exportedOnly, includeTests, paging. Returns: matching declarations with ids, locations and signatures. Uncertainty: name matches only; several results can share a name. Next: symbol_relations, get_context, read_source.",
    inputSchema: object({ query: str('Name, qualified name (Class.method) or file path fragment.', 300), kind: str('Optional symbol kind filter (function, method, class, interface, …).', 40), path: str('Optional repository-relative path or directory prefix.'), exportedOnly: bool('Only exported symbols.'), includeTests: bool('Include symbols in test files (default true).'), ...page(100, 25), ...changeSetArg })
  },
  {
    name: 'symbol_relations',
    description: "Use when: you need one specific relationship of one symbol, such as who calls it or what implements it. Answers: callers / callees / implementations / supertypes / references / importers / imports / transitive_callers. Inputs: symbolId, relation, optional maxDepth for transitive_callers, paging. Returns: edges, each with resolution (resolved/possible/ambiguous/external/unresolved), the method that established it and its evidence class; name-only matches are listed separately and are not call evidence. Uncertainty: dynamic dispatch, reflection and unresolved calls stay unresolved; Python/Rust edges are heuristic. Next: read_source on an edge's location; get_context for a packet.",
    inputSchema: object({ symbolId: str('Symbol id (s:…).', 200), relation: { type: 'string', enum: RELATIONS, description: 'Relationship to return.' }, maxDepth: int('transitive_callers depth (1-6, default 3).', 1, 6), ...page(200, 40), ...changeSetArg }, ['symbolId', 'relation'])
  },
  {
    name: 'read_source',
    description: "Use when: before you state anything about code, to read the exact lines (any indexed file or manifest). Answers: what the code at this location says. Inputs: path+startLine+endLine, or symbolId (with optional surrounding lines), optional changeSetId to read the head snapshot of that change. Returns: numbered lines and the file content hash. Uncertainty: none about the text. Next: record_hypothesis once you have checked a suspicion.",
    inputSchema: object({ path: str('Repository-relative path.'), startLine: int('First line (1-based).', 1, 10_000_000), endLine: int('Last line (at most 400 lines per call).', 1, 10_000_000), symbolId: str('Symbol id (s:…) to read instead of a line range.', 200), contextLines: int('Lines around a symbol (0-40, default 0).', 0, 40), ...changeSetArg })
  },
  {
    name: 'analyze_change',
    description: "Use when: at the start of reviewing a diff (default: merge-base with the default branch \u2026 working tree; or give base/head). Answers: what changed, and where should I look first? Returns: a change set handle (c1), changed files and symbols classified (added/removed/modified/interface-changed/formatting-only/moved), API-surface and dependency changes, review units with import links, and behaviourSignals: renamed/removed/retyped fields with references left in unchanged files, async behaviour changes (removed awaits, return-await in try, forEach), and semantic-server status for Python/Rust. Uncertainty: it describes the change and never judges it; signals are places to look, not defects. Next: list_changes, get_context per unit, change_impact, investigate with the concern a signal names.",
    inputSchema: object({ base: str('Base revision (branch, tag or commit). Default: origin/HEAD, main or master.', 300), head: str('Head revision, or omit for the working tree.', 300), useMergeBase: bool('Compare against merge-base(base, head) (default true), like a pull request.') })
  },
  {
    name: 'list_changes',
    description: "Use when: the change set is larger than analyze_change's summary and you want to page through it. Answers: which symbols or files changed in this unit / with this status? Inputs: view (symbols/files), unit, status, apiSurfaceOnly, includeTests, paging. Returns: changed symbols ordered by attention signals, or changed files with hunks. Uncertainty: the order is a heuristic of attention, not risk. Next: get_context or change_impact on the ids.",
    inputSchema: object({ view: { type: 'string', enum: ['symbols', 'files'], description: 'What to list (default symbols).' }, unit: str('Review unit id (u1…).', 20), status: { type: 'string', enum: CHANGE_STATUSES, description: 'Only symbols with this change status.' }, apiSurfaceOnly: bool('Only symbols whose exported/public contract changed.'), includeTests: bool('Include test files/symbols (default true).'), ...page(200, 50), ...changeSetArg })
  },
  {
    name: 'change_impact',
    description: "Use when: a changed symbol may affect code the diff did not touch. Answers: which unchanged callers, implementations, importers, tests and entry points reach the changed symbols, and do references to removed symbols remain? Inputs: unit, symbolIds, or nothing (every non-test changed symbol), paging. Returns: bounded impact with the weakest resolution along each chain. Uncertainty: unresolved and dynamic calls are not followed; heuristic edges are labelled. Next: read_source on unchanged callers; investigate.",
    inputSchema: object({ unit: str('Review unit id.', 20), symbolIds: ids('Changed or existing symbol ids.'), maxDepth: int('Caller depth (1-6, default 3).', 1, 6), limit: int('Maximum impacted symbols listed (default 60).', 1, 200), ...changeSetArg })
  },
  {
    name: 'get_context',
    description: "Use when: you want a bounded packet to read instead of many small calls. Answers: what do I need to read to understand these symbols / this unit / this range? Inputs: symbolIds, unit, or path+startLine+endLine; depth (symbol, direct, impact, investigation, architecture); budgetChars. Returns: source and diff, call sites, callees, contracts, tests and impact depending on depth; items that did not fit are listed in `omitted` with the call that expands them; `unknowns` lists what could not be established. Uncertainty: the packet is a selection, not the whole program. Next: the calls named in `omitted`; read_source.",
    inputSchema: object({ symbolIds: ids('Symbol ids.'), unit: str('Review unit id.', 20), path: str('Repository-relative path for a file-range target.'), startLine: int('Range start.', 1, 10_000_000), endLine: int('Range end.', 1, 10_000_000), depth: { type: 'string', enum: DEPTHS, description: 'Context depth (default direct).' }, budgetChars: int('Approximate response budget in characters (2000-150000, default 24000).', 2000, 150000), includeArchitecture: bool('Add module structure.'), ...changeSetArg })
  },
  {
    name: 'investigate',
    description: "Use when: you have a specific review question about changed symbols or a unit; pick the concern that fits the kind of change (renamed/removed field \u2192 field-consumers; await/async edits \u2192 async-behaviour; exported signature \u2192 api-compatibility; Python/Rust resolution \u2192 semantic-resolution; retries/writes \u2192 idempotency, side-effects, concurrency; error paths \u2192 error-handling; values crossing functions \u2192 data-flow; tests \u2192 test-coverage). Inputs: concern, symbolIds or unit, limit. Returns: labelled evidence: observation (syntax at the cited lines), relation (compiler/binding/server derived), pattern (name match, a guess), risk (inferred, with assumes and wouldRefute), plus open questions and unknowns. Uncertainty: never a verdict; an empty result does not mean the concern is absent. Next: read_source on cited lines; record_hypothesis.",
    inputSchema: object({ concern: { type: 'string', enum: CONCERNS, description: 'Question to investigate.' }, symbolIds: ids('Symbol ids.', 20), unit: str('Review unit id (its changed symbols are used).', 20), limit: int('Maximum evidence items (default 40).', 1, 120), ...changeSetArg }, ['concern'])
  },
  {
    name: 'record_hypothesis',
    description: "Use when: you suspect, confirm or rule out something and want it tracked across the review (and restarts on the identical change set). Answers: nothing by itself; it stores your reasoning. Inputs: id (to update), title, status (candidate, supported-by-static-evidence, reproduced, disproven, inconclusive), concern, evidence items each with its class and a ref. Returns: the stored hypothesis. Uncertainty: CausalLoom does not execute or judge anything; rejecting (disproven) a hypothesis is always allowed and gates nothing. Next: review_coverage.",
    inputSchema: object({
      id: str('Existing hypothesis id (h1…) to update.', 20), title: str('Short statement of the suspected problem.', 300), file: str('Repository-relative path.'), line: int('Line.', 1, 10_000_000),
      status: { type: 'string', enum: FINDING_STATUSES, description: 'Current status.' }, concern: str('Optional concern (e.g. idempotency).', 40),
      evidence: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, properties: { class: { type: 'string', enum: Object.values(EVIDENCE) }, note: str('What this evidence shows.', 1000), ref: str('Handle or location: s:…, finding id, path:line, or a command.', 400) }, required: ['class', 'note'] }, description: 'Evidence items; each keeps its class.' },
      ...changeSetArg
    }, ['status'])
  },
  {
    name: 'review_coverage',
    description: "Use when: near the end, to see what you have not looked at. Answers: which review units and changed symbols were expanded, which remain (ordered by attention signals), recorded hypotheses by status, and sources of uncertainty (unresolved calls in changed code, files not analyzed). Inputs: paging, changeSetId. Returns: a map of examined and unexamined items. Uncertainty: examined means a tool returned context for it, not that it was reviewed well. It is not a pass/fail check. Next: get_context or investigate on what remains, or report the remaining uncertainty.",
    inputSchema: object({ ...page(200, 40), ...changeSetArg })
  }
];
export const INTEL_TOOL_NAMES = new Set(INTEL_TOOLS.map(tool => tool.name));

/** Validate arguments against the (small) JSON-schema subset used above. */
export function validateIntelArgs(name, raw) {
  const definition = INTEL_TOOLS.find(tool => tool.name === name);
  const check = (schema, value, label) => {
    if (schema.type === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
      for (const key of Object.keys(value)) if (!(key in schema.properties)) throw new Error(`Unknown argument: ${label === 'arguments' ? key : `${label}.${key}`}`);
      for (const key of schema.required ?? []) if (value[key] === undefined) throw new Error(`${key} is required.`);
      for (const [key, sub] of Object.entries(schema.properties)) if (value[key] !== undefined) check(sub, value[key], label === 'arguments' ? key : `${label}.${key}`);
      return;
    }
    if (schema.type === 'string') {
      if (typeof value !== 'string') throw new Error(`${label} must be a string.`);
      if (schema.maxLength && value.length > schema.maxLength) throw new Error(`${label} must be at most ${schema.maxLength} characters.`);
      if (schema.enum && !schema.enum.includes(value)) throw new Error(`${label} must be one of: ${schema.enum.join(', ')}.`);
      return;
    }
    if (schema.type === 'integer') {
      if (!Number.isInteger(value) || value < schema.minimum || value > schema.maximum) throw new Error(`${label} must be an integer from ${schema.minimum} to ${schema.maximum}.`);
      return;
    }
    if (schema.type === 'boolean') { if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`); return; }
    if (schema.type === 'array') {
      if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
      if (value.length > schema.maxItems) throw new Error(`${label} accepts at most ${schema.maxItems} items.`);
      value.forEach((item, position) => check(schema.items, item, `${label}[${position}]`));
    }
  };
  const args = raw ?? {};
  check(definition.inputSchema, args, 'arguments');
  for (const key of ['path']) {
    if (args[key] === undefined) continue;
    const normalized = args[key].replaceAll('\\', '/').replace(/^\.\//, '');
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').some(part => part === '..' || part === '')) throw new Error('path must be repository-relative without traversal.');
    args[key] = normalized;
  }
  return args;
}

const paginate = (items, { limit, offset = 0 }) => ({ items: items.slice(offset, offset + limit), pagination: { total: items.length, offset, limit, nextOffset: offset + limit < items.length ? offset + limit : null } });

// Type and interface signatures include their whole body; listings show the start (read_source has the rest).
const MAX_SIGNATURE_CHARS = 400;
const clip = text => typeof text === 'string' && text.length > MAX_SIGNATURE_CHARS ? `${text.slice(0, MAX_SIGNATURE_CHARS)}… [${text.length} chars; read_source for the full text]` : text;

function describeRestore(state) {
  if (!state) return { status: 'none' };
  if (state.status === 'restored') return { ...state, meaning: 'Hypotheses and coverage from an earlier server session on this exact change set (same effective base, head and head snapshot) were restored.' };
  if (state.status === 'stale') return { ...state, meaning: 'Saved review state exists for this base and head but a different head snapshot; it was not restored and was kept aside.' };
  return state;
}

function compactSymbol(symbol) {
  return {
    id: symbol.id, name: symbol.qualifiedName, kind: symbol.kind, file: symbol.file, status: symbol.status, changes: symbol.changes,
    lines: symbol.new ? symbol.new.lines : symbol.old?.lines,
    ...(symbol.apiSurface ? { apiSurface: true } : {}), ...(symbol.packagePublic ? { packagePublic: true } : {}),
    ...(symbol.status === 'interface-changed' || symbol.status === 'moved-and-changed' ? { oldSignature: clip(symbol.old?.signature), newSignature: clip(symbol.new?.signature) } : {}),
    ...(symbol.role === 'test' ? { role: 'test' } : {})
  };
}

/** Attention order for unexplored items: a prioritization hint, not a risk score. */
function attention(symbol) {
  let score = 0;
  if (symbol.status === 'removed') score += 5;
  if (symbol.status === 'interface-changed' || symbol.status === 'moved-and-changed') score += 4;
  if (symbol.packagePublic) score += 3;
  if (symbol.apiSurface) score += 2;
  if (symbol.status === 'modified') score += 1;
  if (symbol.role === 'test') score -= 3;
  return score;
}

export class IntelTools {
  constructor(engine) {
    this.engine = engine;
  }

  async #context(changeSetId, { needChangeSet = false } = {}) {
    const working = await this.engine.refresh({ signal: this.signal });
    let changeSet = changeSetId ? this.engine.findChangeSet(changeSetId) : this.engine.latestChangeSet();
    if (changeSetId && !changeSet) throw new Error(`Unknown change set ${changeSetId}; call analyze_change first.`);
    if (needChangeSet && !changeSet) throw new Error('No change set yet; call analyze_change first.');
    return { changeSet, index: changeSet?.index ?? working, working };
  }

  /** Symbol lookups prefer the change set's head index, then the working tree. */
  #indexFor(env, symbolId) {
    if (env.index.symbols.has(symbolId)) return env.index;
    if (env.working.symbols.has(symbolId)) return env.working;
    const removed = env.changeSet?.symbols.find(symbol => symbol.id === symbolId && symbol.status === 'removed');
    if (removed) throw new Error(`Symbol ${symbolId} (${removed.qualifiedName}) was removed by change set ${env.changeSet.id}; use get_context or change_impact with it to see what still refers to it.`);
    throw new Error(`Unknown symbol id ${symbolId} in the current snapshot. Symbol ids survive edits that keep file, qualified name and kind; use find_symbols to look it up again.`);
  }

  #explore(env, kind, id, detail = {}) { this.engine.markExplored(kind, id, detail, env?.changeSet ?? null); }

  async call(name, args, { signal } = {}) {
    this.signal = signal;
    const handler = this[`tool_${name}`];
    const result = await handler.call(this, args);
    const text = JSON.stringify(result);
    if (text.length > MAX_RESPONSE_CHARS) {
      return { error: 'response-too-large', chars: text.length, limit: MAX_RESPONSE_CHARS, hint: 'Narrow the request (smaller limit, a single unit or fewer symbols, a smaller budgetChars).' };
    }
    return result;
  }

  async tool_repository_overview() {
    const index = await this.engine.refresh({ signal: this.signal });
    const { report } = await this.engine.adapterMap();
    const snapshot = index.snapshot;
    const byLanguage = {};
    const byRole = {};
    for (const entry of snapshot.entries.values()) {
      if (entry.language) byLanguage[entry.language] = (byLanguage[entry.language] ?? 0) + 1;
      byRole[entry.primary] = (byRole[entry.primary] ?? 0) + 1;
    }
    return {
      schema: 'causalloom.overview.v1', snapshot: snapshot.id, identityBasis: snapshot.identityBasis,
      git: { available: snapshot.git.available, head: snapshot.git.head ?? null, branch: snapshot.git.branch ?? null, dirty: snapshot.git.dirty ?? null, dirtyPaths: (snapshot.git.dirtyPaths ?? []).slice(0, 30) },
      files: { listed: snapshot.entries.size, read: Object.keys(snapshot.contents).length, byLanguage, byRole, omitted: { files: snapshot.omitted.files, tooLarge: snapshot.omitted.tooLarge.slice(0, 20), symlinks: snapshot.omitted.symlinks.slice(0, 20), beyondFileLimit: snapshot.omitted.beyondFileLimit } },
      packages: snapshot.packages.slice(0, 60).map(item => ({ name: item.name, dir: item.dir, manifest: item.manifest })),
      adapters: report,
      semanticServers: { ...this.engine.semantic.status(), expand: 'investigate {concern: "semantic-resolution"} on Python/Rust units (only when the server is enabled)' },
      index: index.summary(),
      evidenceClasses: {
        [EVIDENCE.OBSERVED]: 'the syntax exists at the cited span',
        [EVIDENCE.STATIC]: 'established by a compiler/type checker (TypeScript) or exact import resolution',
        [EVIDENCE.HEURISTIC]: 'established by naming, conventions, syntactic binding or patterns; verify before relying on it',
        [EVIDENCE.HYPOTHESIS]: 'stated by the reviewing model (record_hypothesis); never produced by CausalLoom',
        [EVIDENCE.RUNTIME]: 'reported by the reviewer from executing code; CausalLoom does not execute code'
      },
      workflow: 'analyze_change → list_changes / review units → get_context (direct, then impact) → investigate specific concerns → read_source to verify → record_hypothesis → review_coverage to see what remains unexamined.'
    };
  }

  async tool_find_symbols(args) {
    const env = await this.#context(args.changeSetId);
    const result = env.index.findSymbols({ query: args.query ?? '', kind: args.kind ?? null, path: args.path ?? null, exportedOnly: args.exportedOnly ?? false, includeTests: args.includeTests ?? true, limit: args.limit ?? 25, offset: args.offset ?? 0 });
    return { snapshot: env.index.snapshot.id, total: result.total, items: result.items, pagination: { offset: args.offset ?? 0, limit: args.limit ?? 25, nextOffset: (args.offset ?? 0) + (args.limit ?? 25) < result.total ? (args.offset ?? 0) + (args.limit ?? 25) : null } };
  }

  async tool_symbol_relations(args) {
    const env = await this.#context(args.changeSetId);
    const index = this.#indexFor(env, args.symbolId);
    const symbol = index.symbols.get(args.symbolId);
    const limit = args.limit ?? 40;
    const offset = args.offset ?? 0;
    this.#explore(env, 'symbol', symbol.id, { via: `relations:${args.relation}` });
    const base = { snapshot: index.snapshot.id, symbol: index.brief(symbol.id), relation: args.relation };
    switch (args.relation) {
      case 'callers': {
        const all = index.callers(symbol.id, { limit: 100_000, includeNameOnly: true });
        const { items, pagination } = paginate(all.items, { limit, offset });
        return { ...base, items: items.map(item => ({ ...item, caller: index.brief(item.from).qualifiedName })), pagination, nameOnlyCandidates: all.nameOnly, note: 'resolved = the checker or import binding identifies this declaration; possible = a call through a supertype member that may dispatch here; ambiguous = one of several candidates.' };
      }
      case 'callees': {
        const all = index.callees(symbol.id, { limit: 100_000 });
        const { items, pagination } = paginate(all.items, { limit, offset });
        return { ...base, byResolution: all.byResolution, items: items.map(item => ({ ...item, ...(item.to ? { target: index.brief(item.to).qualifiedName } : {}) })), pagination };
      }
      case 'implementations': {
        const { members, subtypes } = index.implementationsOf(symbol.id);
        return { ...base, members: members.slice(0, limit).map(id => index.brief(id)), subtypes: subtypes.slice(0, limit).map(id => index.brief(id)), evidence: EVIDENCE.STATIC, method: 'declared extends/implements edges and member-name matching within the hierarchy' };
      }
      case 'supertypes': return { ...base, items: index.supertypesOf(symbol.id).map(edge => ({ ...edge, ...(edge.to ? { target: index.brief(edge.to).qualifiedName } : {}) })) };
      case 'references': {
        const result = await index.references(symbol.id, { limit: offset + limit });
        return { ...base, ...result, items: (result.items ?? []).slice(offset, offset + limit) };
      }
      case 'importers': {
        const all = index.importersOf(symbol.file);
        const { items, pagination } = paginate(all, { limit, offset });
        return { ...base, file: symbol.file, items, pagination, evidence: EVIDENCE.STATIC };
      }
      case 'imports': return { ...base, file: symbol.file, items: index.importsOf(symbol.file).slice(offset, offset + limit) };
      case 'transitive_callers': {
        const { nodes, truncated } = index.transitiveCallers([symbol.id], { maxDepth: args.maxDepth ?? 3, maxNodes: 2000 });
        const all = [...nodes].filter(([id]) => id !== symbol.id).map(([id, info]) => ({ ...index.brief(id), depth: info.depth, via: info.via, chainResolution: info.resolution }))
          .sort((a, b) => a.depth - b.depth || a.file.localeCompare(b.file));
        const { items, pagination } = paginate(all, { limit, offset });
        return { ...base, maxDepth: args.maxDepth ?? 3, truncated, items, pagination, note: 'chainResolution is the weakest edge on the path back to the symbol. Unresolved calls are not followed, so callers through them are missing.' };
      }
    }
    throw new Error(`relation must be one of ${RELATIONS.join(', ')}`);
  }

  async tool_read_source(args) {
    const env = await this.#context(args.changeSetId);
    let index = env.index;
    let file = args.path;
    let start = args.startLine;
    let end = args.endLine;
    if (args.symbolId) {
      index = this.#indexFor(env, args.symbolId);
      const symbol = index.symbols.get(args.symbolId);
      file = symbol.file;
      start = Math.max(1, symbol.startLine - (args.contextLines ?? 0));
      end = symbol.endLine + (args.contextLines ?? 0);
      this.#explore(env, 'symbol', symbol.id, { via: 'read_source' });
    } else if (!file || !start || !end) throw new Error('Give symbolId, or path with startLine and endLine.');
    let content = index.snapshot.contents[file];
    if (content === undefined && index !== env.working) { index = env.working; content = index.snapshot.contents[file]; }
    if (content === undefined) throw new Error(`File is not in the indexed snapshot: ${file}`);
    const lines = content.split(/\r?\n/);
    if (start > lines.length) throw new Error(`startLine exceeds file length (${lines.length} lines).`);
    if (end < start) throw new Error('endLine must not be before startLine.');
    const truncated = end - start + 1 > 400;
    if (truncated) end = start + 399;
    end = Math.min(end, lines.length);
    return { snapshot: index.snapshot.id, file, lines: [start, end], totalLines: lines.length, fileSha256: createHash('sha256').update(content).digest('hex'), ...(truncated ? { truncated: true } : {}), evidence: EVIDENCE.OBSERVED, text: numberedLines(content, start, end) };
  }

  async tool_analyze_change(args) {
    const { changeSet, index } = await this.engine.changeSet({ base: args.base, head: args.head ?? WORKTREE, useMergeBase: args.useMergeBase ?? true });
    const symbolsById = new Map(changeSet.symbols.map(symbol => [symbol.id, symbol]));
    const units = changeSet.units.map(unit => ({
      id: unit.id, category: unit.category, title: unit.title, package: unit.package, stats: unit.stats, links: unit.links,
      files: unit.files.slice(0, 15), ...(unit.files.length > 15 ? { moreFiles: unit.files.length - 15 } : {}),
      topSymbols: unit.symbols.map(id => symbolsById.get(id)).filter(Boolean).sort((a, b) => attention(b) - attention(a)).slice(0, 6).map(symbol => `${symbol.status} ${symbol.kind} ${symbol.qualifiedName}`)
    }));
    const signals = await this.#behaviourSignals(changeSet);
    const order = [...units].sort((a, b) => (a.category === 'source' ? 0 : a.category === 'test' ? 2 : 1) - (b.category === 'source' ? 0 : b.category === 'test' ? 2 : 1) || (b.stats.interfaceChanges + b.stats.apiSurface) - (a.stats.interfaceChanges + a.stats.apiSurface) || b.stats.symbolsChanged - a.stats.symbolsChanged).map(unit => unit.id);
    return {
      schema: 'causalloom.change.v1', changeSetId: changeSet.id, snapshot: index.snapshot.id,
      comparison: changeSet.comparison, summary: changeSet.summary,
      dependencies: changeSet.dependencies.slice(0, 40), ...(changeSet.dependencies.length > 40 ? { moreDependencies: changeSet.dependencies.length - 40 } : {}),
      units: units.slice(0, 80), ...(units.length > 80 ? { moreUnits: units.length - 80 } : {}),
      suggestedOrder: { units: order.slice(0, 80), basis: 'source before config before tests; interface/API changes first; then size. A reading order, not a priority judgement.' },
      behaviourSignals: signals,
      notes: changeSet.notes, method: changeSet.method,
      reviewState: describeRestore(changeSet.reviewState),
      next: 'list_changes for symbols/files, get_context {unit} or {symbolIds} to read a unit, change_impact for unchanged code affected, investigate {concern:"field-consumers"|"async-behaviour"} to expand behaviourSignals.'
    };
  }

  /** Short pointers to field and async behaviour changes; investigate expands them. */
  async #behaviourSignals(changeSet) {
    const result = {};
    try {
      const fields = await this.engine.fieldChanges(changeSet);
      result.fields = {
        total: fields.fields.length,
        items: fields.fields.slice(0, 12).map(field => ({
          change: field.change, field: `${field.owner}.${field.oldName}`, ...(field.newName && field.newName !== field.oldName ? { newName: field.newName } : {}),
          file: field.declaration.head?.file ?? field.declaration.base.file, line: field.declaration.head?.line ?? field.declaration.base.line,
          referencesInUnchangedFiles: field.headReferences.inUnchangedFiles,
          strongestMatch: field.headReferences.items.some(ref => ref.baseResolution) ? 'resolved-on-base' : field.headReferences.items.some(ref => ref.match.kind === 'type-lacks-property') ? 'type-lacks-property' : field.headReferences.items.some(ref => ref.match.kind === 'checker-declaration') ? 'checker-declaration' : field.headReferences.total ? 'name-only' : 'none',
          ...(field.implementations?.some(impl => impl.declaresOldName) ? { implementationsStillDeclaringOldName: field.implementations.filter(impl => impl.declaresOldName).length } : {})
        })),
        ...(fields.fields.length > 12 ? { notListed: fields.fields.length - 12 } : {}),
        expand: 'investigate {concern: "field-consumers", unit}'
      };
    } catch (error) { result.fields = { error: `field analysis failed: ${error.message}` }; }
    try {
      const asyncChanges = this.engine.asyncChanges(changeSet);
      const notable = asyncChanges.results.filter(item => item.classification !== 'likely-equivalent');
      result.async = {
        counts: asyncChanges.counts,
        items: notable.slice(0, 12).map(item => ({ kind: item.kind, classification: item.classification, symbol: item.symbol.qualifiedName, symbolId: item.symbol.id, file: item.symbol.file, line: item.head?.line, callers: item.callers.total })),
        ...(notable.length > 12 ? { notListed: notable.length - 12 } : {}),
        expand: 'investigate {concern: "async-behaviour", symbolIds}'
      };
    } catch (error) { result.async = { error: `async analysis failed: ${error.message}` }; }
    const semanticLanguages = [...new Set(changeSet.symbols.map(symbol => symbol.language).filter(language => language === 'python' || language === 'rust'))];
    if (semanticLanguages.length) {
      const status = this.engine.semantic.status().servers;
      result.semantic = {
        languages: Object.fromEntries(semanticLanguages.map(language => [language, status[language]?.state ?? 'unknown'])),
        meaning: 'Call resolution for these languages is syntactic. A type checker can be asked for definitions and references of changed symbols; its answers are shown beside ours, never merged.',
        expand: 'investigate {concern: "semantic-resolution", unit} (needs CAUSALLOOM_SEMANTIC and the server installed; otherwise it reports why not)'
      };
    }
    result.meaning = 'Changes in behaviour or shape that the diff alone does not show; places to look, not defects.';
    return result;
  }

  async tool_list_changes(args) {
    const { changeSet } = await this.#context(args.changeSetId, { needChangeSet: true });
    const unit = args.unit ? changeSet.units.find(item => item.id === args.unit) : null;
    if (args.unit && !unit) throw new Error(`Unknown review unit ${args.unit} in change set ${changeSet.id}.`);
    const inUnit = file => !unit || unit.files.includes(file);
    const includeTests = args.includeTests ?? true;
    if ((args.view ?? 'symbols') === 'files') {
      const files = changeSet.files.filter(file => inUnit(file.path) && (includeTests || file.category !== 'test'))
        .map(file => ({ path: file.path, ...(file.oldPath && file.oldPath !== file.path ? { oldPath: file.oldPath } : {}), status: file.status, category: file.category, language: file.language, linesAdded: file.linesAdded, linesDeleted: file.linesDeleted, hunks: file.hunks ?? 0, binary: file.binary || undefined, symbolChanges: file.symbolChanges }));
      return { changeSetId: changeSet.id, view: 'files', ...paginate(files, { limit: args.limit ?? 50, offset: args.offset ?? 0 }) };
    }
    const symbols = changeSet.symbols
      .filter(symbol => inUnit(symbol.file) && (!args.status || symbol.status === args.status) && (!args.apiSurfaceOnly || symbol.apiSurface) && (includeTests || symbol.role !== 'test'))
      .sort((a, b) => attention(b) - attention(a) || a.file.localeCompare(b.file))
      .map(compactSymbol);
    return { changeSetId: changeSet.id, view: 'symbols', ...paginate(symbols, { limit: args.limit ?? 50, offset: args.offset ?? 0 }) };
  }

  #targets(env, args) {
    const { changeSet } = env;
    let targets = [];
    if (args.unit) {
      const unit = changeSet?.units.find(item => item.id === args.unit);
      if (!unit) throw new Error(`Unknown review unit ${args.unit}; call analyze_change first.`);
      targets = changeSet.symbols.filter(symbol => unit.files.includes(symbol.file) && symbol.status !== 'formatting-only');
      this.#explore(env, 'unit', `${changeSet.id}:${unit.id}`);
    }
    for (const id of args.symbolIds ?? []) {
      const changed = changeSet?.symbols.find(symbol => symbol.id === id);
      if (changed) targets.push(changed);
      else { this.#indexFor(env, id); targets.push({ id }); }
    }
    return targets;
  }

  async tool_change_impact(args) {
    const env = await this.#context(args.changeSetId, { needChangeSet: !args.symbolIds?.length });
    let targets = this.#targets(env, args);
    if (!args.unit && !args.symbolIds?.length) targets = env.changeSet.symbols.filter(symbol => symbol.role !== 'test' && !['added', 'formatting-only'].includes(symbol.status));
    if (!targets.length) return { changeSetId: env.changeSet?.id, targets: [], note: 'No changed non-test symbols (or only additions/formatting) to trace. Added symbols have no existing callers in the base.' };
    const started = performance.now();
    const impact = await this.engine.impact(env.index, env.changeSet, targets, { maxDepth: args.maxDepth ?? 3, limit: args.limit ?? 60 });
    for (const target of targets) this.#explore(env, 'symbol', target.id, { via: 'change_impact' });
    return { changeSetId: env.changeSet?.id ?? null, snapshot: env.index.snapshot.id, elapsedMs: Math.round(performance.now() - started), ...impact };
  }

  async tool_get_context(args) {
    const env = await this.#context(args.changeSetId);
    if (!args.symbolIds?.length && !args.unit && !args.path) throw new Error('Give symbolIds, unit, or path (with optional startLine/endLine).');
    if (args.unit && !env.changeSet) throw new Error('unit requires a change set; call analyze_change first.');
    let index = env.index;
    if (args.symbolIds?.length) {
      const indexes = new Set(args.symbolIds.map(id => { try { return this.#indexFor(env, id); } catch (error) { if (env.changeSet?.symbols.some(symbol => symbol.id === id)) return env.index; throw error; } }));
      if (indexes.size > 1) throw new Error('These symbols come from different snapshots (working tree and change-set head); request them separately.');
      index = [...indexes][0];
    }
    const packet = await buildContextPacket({ index, engine: this.engine, changeSet: index === env.index ? env.changeSet : null }, {
      symbols: args.symbolIds, unit: args.unit, file: args.path, lines: args.path ? [args.startLine ?? 1, args.endLine ?? Number.MAX_SAFE_INTEGER] : undefined
    }, { depth: args.depth ?? 'direct', budgetChars: args.budgetChars ?? 24_000, includeArchitecture: args.includeArchitecture ?? false });
    for (const target of packet.targets ?? []) this.#explore(env, 'symbol', target.id, { via: `context:${packet.depth}` });
    if (args.unit) this.#explore(env, 'unit', `${env.changeSet.id}:${args.unit}`, { via: `context:${packet.depth}` });
    return packet;
  }

  async tool_investigate(args) {
    const env = await this.#context(args.changeSetId);
    const targets = this.#targets(env, args);
    if (!targets.length) throw new Error('Give symbolIds or a unit.');
    const symbolIds = targets.map(target => target.id).slice(0, 40);
    const index = symbolIds.some(id => env.index.symbols.has(id)) ? env.index : env.working;
    const result = await investigate({ index, engine: this.engine, changeSet: index === env.index ? env.changeSet : null }, args.concern, symbolIds, { limit: args.limit ?? 40 });
    for (const id of symbolIds) this.#explore(env, 'symbol', id, { via: `investigate:${args.concern}` });
    return { changeSetId: env.changeSet?.id ?? null, ...result, ...(targets.length > 40 ? { note: `Investigated the first 40 of ${targets.length} symbols; pass symbolIds to choose.` } : {}) };
  }

  async tool_record_hypothesis(args) {
    const evidence = (args.evidence ?? []).map(item => ({ ...item, ...(item.class === EVIDENCE.RUNTIME ? { reportedBy: 'reviewer' } : {}) }));
    const existing = args.id ? this.engine.hypotheses.get(args.id) : null;
    if (args.id && !existing) throw new Error(`Unknown hypothesis ${args.id}.`);
    const merged = existing ? [...existing.evidence, ...evidence] : evidence;
    // Consistency of the record (not a judgement of the claim).
    if (args.status === 'reproduced' && !merged.some(item => item.class === EVIDENCE.RUNTIME)) throw new Error('status "reproduced" needs at least one evidence item of class runtime-verified describing what was run and observed.');
    if (args.status === 'supported-by-static-evidence' && !merged.some(item => [EVIDENCE.OBSERVED, EVIDENCE.STATIC].includes(item.class) && item.ref)) throw new Error('status "supported-by-static-evidence" needs an observed-source-fact or static-derived evidence item with a ref (symbol id, finding id or path:line).');
    if (['disproven', 'inconclusive'].includes(args.status) && !merged.length) throw new Error(`status "${args.status}" needs at least one evidence item saying why.`);
    if (!existing && !args.title) throw new Error('title is required for a new hypothesis.');
    const now = new Date().toISOString();
    const record = existing ?? { id: `h${++this.engine.hypothesisCounter}`, uid: randomBytes(8).toString('hex'), created: now, history: [] };
    if (existing) record.history.push({ status: existing.status, at: existing.updated });
    Object.assign(record, {
      title: args.title ?? existing?.title, file: args.file ?? existing?.file ?? null, line: args.line ?? existing?.line ?? null,
      concern: args.concern ?? existing?.concern ?? null, status: args.status, evidence: merged, updated: now,
      changeSetId: args.changeSetId ?? existing?.changeSetId ?? this.engine.latestChangeSet()?.id ?? null
    });
    if (!record.changeSetId) record.snapshot = existing?.snapshot ?? this.engine.index?.snapshot.id ?? null;
    if (record.changeSetId && !this.engine.findChangeSetQuietly(record.changeSetId)) this.engine.findChangeSet(record.changeSetId); // throws for stale/dropped handles
    this.engine.saveHypothesis(record);
    const persisted = this.engine.reviewState.enabled;
    return { recorded: record, note: `${persisted ? 'Saved with ' + (record.changeSetId ? 'the change set identity (effective base commit, head, head snapshot)' : `snapshot ${record.snapshot}`) + '; restored after a server restart only onto that identity.' : 'Kept in memory only (persistence disabled).'} Evidence classes are kept as given; runtime evidence is the reviewer's report, not CausalLoom's.` };
  }

  async tool_review_coverage(args) {
    const { changeSet, index } = await this.#context(args.changeSetId, { needChangeSet: true });
    const coverage = this.engine.coverage;
    const exploredSymbol = id => coverage.get(`symbol:${id}`);
    const units = changeSet.units.map(unit => {
      const symbols = unit.symbols;
      const explored = symbols.filter(id => exploredSymbol(id));
      return { id: unit.id, category: unit.category, title: unit.title, expanded: coverage.has(`unit:${changeSet.id}:${unit.id}`), symbolsChanged: symbols.length, symbolsExamined: explored.length };
    });
    const reviewable = changeSet.symbols.filter(symbol => symbol.status !== 'formatting-only');
    const unexplored = reviewable.filter(symbol => !exploredSymbol(symbol.id)).sort((a, b) => attention(b) - attention(a)).map(compactSymbol);
    // Uncertainty in the changed code.
    const unresolvedCalls = { total: 0, byFile: {} };
    for (const symbol of reviewable) {
      if (symbol.status === 'removed') continue;
      for (const ref of index.callsOut.get(symbol.id) ?? []) {
        const call = index.call(ref);
        if (call.resolution === RESOLUTION.UNRESOLVED) { unresolvedCalls.total++; unresolvedCalls.byFile[ref.file] = (unresolvedCalls.byFile[ref.file] ?? 0) + 1; }
      }
    }
    const notAnalyzed = changeSet.files.filter(file => file.binary || (file.category === 'source' && !index.facts.has(file.path) && file.status !== 'deleted'))
      .map(file => ({ path: file.path, reason: file.binary ? 'binary' : `no ${file.language ?? 'language'} adapter facts (unsupported or unavailable language, or file too large)` }));
    const syntacticOnly = [...new Set(changeSet.files.filter(file => ['python', 'rust'].includes(file.language)).map(file => file.language))];
    const hypotheses = [...this.engine.hypotheses.values()].filter(item => !item.changeSetId || item.changeSetId === changeSet.id);
    const byStatus = {};
    for (const item of hypotheses) byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
    return {
      changeSetId: changeSet.id, snapshot: index.snapshot.id,
      units, symbols: { changed: reviewable.length, examined: reviewable.length - unexplored.length },
      unexamined: paginate(unexplored, { limit: args.limit ?? 40, offset: args.offset ?? 0 }),
      hypotheses: { byStatus, items: hypotheses.slice(0, 50).map(item => ({ id: item.id, title: item.title, status: item.status, file: item.file, line: item.line, evidenceClasses: [...new Set(item.evidence.map(entry => entry.class))] })) },
      uncertainty: {
        unresolvedCallsInChangedCode: { total: unresolvedCalls.total, byFile: Object.fromEntries(Object.entries(unresolvedCalls.byFile).sort((a, b) => b[1] - a[1]).slice(0, 15)) },
        filesNotAnalyzed: notAnalyzed.slice(0, 30),
        syntacticOnlyLanguages: syntacticOnly.length ? { languages: syntacticOnly, meaning: 'call resolution in these files is binding/name based, not type-checked' } : undefined
      },
      persistence: { enabled: this.engine.reviewState.enabled, restore: describeRestore(changeSet.reviewState) },
      meaning: '"examined" means a tool returned context for the item, in this session or in an earlier session on the identical change set (restored); it does not mean the item was reviewed well or is correct.'
    };
  }
}
