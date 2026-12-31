/**
 * Repository-wide code index: symbols, call sites, imports and type hierarchy
 * from every available language adapter, with incremental rebuilds.
 *
 * Reuse order for each file's facts: previous in-memory index (same
 * fingerprint) → persistent cache → extraction. For TypeScript the
 * fingerprint covers the file's transitive imports, so a change invalidates
 * exactly the files whose resolution could change. The previous TypeScript
 * Program and parsed SourceFiles are handed to the compiler for structural
 * reuse.
 *
 * All queries are bounded and report resolution status and evidence class
 * per relationship. Unresolved call sites are kept and can be surfaced as
 * name-only (heuristic) candidates — never as resolved callers.
 */
import { createHash } from 'node:crypto';
import { EVIDENCE, RESOLUTION, CALLABLE_KINDS, TYPE_KINDS, moduleSymbolId } from '../languages/contract.mjs';
import { loadAdapters } from '../languages/registry.mjs';
import { TsModuleResolver } from '../languages/ts-resolution.mjs';
import { typescriptAdapter } from '../languages/typescript.mjs';
import { dependencyFingerprints, reverseClosure } from './fingerprint.mjs';
import { FactsCache } from './cache.mjs';
import { INDEXED_LANGUAGES, packageFor } from '../snapshot.mjs';

export const INDEX_SCHEMA = 'causalloom.index.v1';

class Cancelled extends Error {
  constructor() { super('Indexing was cancelled.'); this.name = 'AbortError'; }
}

/**
 * Only the parts of a manifest that influence module resolution participate in
 * fingerprints, so a version bump in package.json does not invalidate the cache.
 */
function resolutionRelevantText(filePath, text) {
  if (!/package\.json$/.test(filePath)) return text;
  try {
    const json = JSON.parse(text);
    return JSON.stringify([json.name, json.main, json.module, json.types, json.typings, json.exports, json.source, json.type, json.workspaces]);
  } catch { return text; }
}

/** `super.m()` / `super().m()`: bound to the parent's method, never dispatched to an override. */
const isSuperCall = call => /^super\b/.test(call.name ?? '');

function checkSignal(signal) { if (signal?.aborted) throw new Cancelled(); }

const TS_CONFIG_RE = /(?:^|\/)(?:tsconfig[^/]*\.json|jsconfig[^/]*\.json|package\.json)$/;

export class CodeIndex {
  /**
   * @param {object} snapshot from takeSnapshot / snapshotFromFiles
   * @param {{ previous?: CodeIndex, cache?: FactsCache|null, signal?: AbortSignal, onProgress?: Function }} options
   */
  static async build(snapshot, { previous = null, cache = null, signal = null, onProgress = null } = {}) {
    const started = performance.now();
    const timings = {};
    const mark = (phase, since) => { timings[phase] = Math.round(performance.now() - since); };
    const { byLanguage, report } = await loadAdapters(new Set([...snapshot.entries.values()].map(entry => entry.language)));
    const index = new CodeIndex(snapshot, report);
    const stats = { files: 0, fromMemory: 0, fromCache: 0, extracted: 0, unsupported: 0, byAdapter: {} };

    // Group read source files by adapter.
    const groups = new Map();
    for (const [filePath, entry] of snapshot.entries) {
      if (!entry.read || !(filePath in snapshot.contents)) continue;
      if (!INDEXED_LANGUAGES.has(entry.language)) continue;
      const adapter = byLanguage.get(entry.language);
      if (!adapter) { stats.unsupported++; index.unsupportedFiles.push({ path: filePath, language: entry.language }); continue; }
      if (!groups.has(adapter)) groups.set(adapter, []);
      groups.get(adapter).push(filePath);
    }

    for (const [adapter, paths] of groups) {
      checkSignal(signal);
      const t0 = performance.now();
      const adapterStats = { files: paths.length, fromMemory: 0, fromCache: 0, extracted: 0 };
      if (adapter === typescriptAdapter) await index.#buildTypeScript(paths, { previous, cache, signal, adapterStats });
      else await index.#buildPerFile(adapter, paths, { previous, cache, signal, adapterStats });
      mark(`index:${adapter.id}`, t0);
      stats.byAdapter[adapter.id] = adapterStats;
      stats.files += paths.length;
      stats.fromMemory += adapterStats.fromMemory;
      stats.fromCache += adapterStats.fromCache;
      stats.extracted += adapterStats.extracted;
      onProgress?.({ adapter: adapter.id, ...adapterStats });
    }
    checkSignal(signal);
    const t1 = performance.now();
    index.#buildMaps();
    mark('relations', t1);
    timings.total = Math.round(performance.now() - started);
    index.stats = { ...stats, cache: cache?.stats ?? null, timings };
    return index;
  }

  constructor(snapshot, adapterReport) {
    this.schema = INDEX_SCHEMA;
    this.snapshot = snapshot;
    this.adapterReport = adapterReport;
    this.facts = new Map();
    this.fingerprints = new Map();
    this.unsupportedFiles = [];
    this.ts = { session: null, resolver: null, sourceFileCache: new Map(), importEdges: new Map(), importEdgeHashes: new Map() };
  }

  async #buildTypeScript(paths, { previous, cache, signal, adapterStats }) {
    const files = {};
    for (const filePath of paths) files[filePath] = this.snapshot.contents[filePath];
    // Resolution configuration (tsconfig paths, workspace packages) is part of every fingerprint.
    const configHash = createHash('sha256');
    for (const [filePath, text] of Object.entries(this.snapshot.contents).sort(([a], [b]) => a.localeCompare(b))) {
      if (!TS_CONFIG_RE.test(filePath)) continue;
      files[filePath] = text;
      configHash.update(filePath).update('\0').update(resolutionRelevantText(filePath, text)).update('\0');
    }
    this.ts.configHash = configHash.digest('hex');
    const resolver = new TsModuleResolver(files, paths);
    this.ts.resolver = resolver;
    const hashes = new Map(paths.map(filePath => [filePath, this.snapshot.entries.get(filePath).hash]));
    // Cheap import pre-pass, reusing previous edges for unchanged content.
    // A file that appears or goes away can change where an unchanged import leads.
    this.ts.pathSet = paths.join('\0');
    const samePaths = previous?.ts.pathSet === this.ts.pathSet;
    const edges = new Map();
    for (const filePath of paths) {
      const hash = hashes.get(filePath);
      const reusable = samePaths && previous.ts.configHash === this.ts.configHash && previous.ts.importEdgeHashes.get(filePath) === hash;
      const targets = reusable ? previous.ts.importEdges.get(filePath) : typescriptAdapter.preprocessImports(filePath, files[filePath], resolver);
      edges.set(filePath, targets);
      this.ts.importEdgeHashes.set(filePath, hash);
    }
    this.ts.importEdges = edges;
    // Dependency part of each fingerprint: comment/whitespace-insensitive token hashes (reused by content hash).
    const previousTokenHashes = previous?.ts.tokenHashes ?? new Map();
    this.ts.tokenHashes = new Map();
    const dependencyHashes = new Map();
    for (const filePath of paths) {
      const contentHash = hashes.get(filePath);
      const tokenHash = previousTokenHashes.get(contentHash) ?? typescriptAdapter.dependencyHash(filePath, files[filePath]);
      this.ts.tokenHashes.set(contentHash, tokenHash);
      dependencyHashes.set(filePath, tokenHash);
    }
    const salt = `${typescriptAdapter.id}@${typescriptAdapter.version}\0${this.ts.configHash}`;
    const dependencyGraph = dependencyFingerprints(paths, edges, dependencyHashes, salt);
    // A file's own facts carry its line numbers, so its own content hash is part of its key.
    const fingerprints = new Map(paths.map(filePath => [filePath, createHash('sha256').update(dependencyGraph.fingerprints.get(filePath)).update('\0').update(hashes.get(filePath)).digest('hex')]));
    const { components, largestComponent } = dependencyGraph;
    this.ts.dependencyGraph = { components, largestComponent };

    const misses = [];
    for (const filePath of paths) {
      checkSignal(signal);
      const fingerprint = fingerprints.get(filePath);
      this.fingerprints.set(filePath, fingerprint);
      const remembered = previous?.fingerprints.get(filePath) === fingerprint ? previous.facts.get(filePath) : null;
      if (remembered) { this.facts.set(filePath, remembered); adapterStats.fromMemory++; continue; }
      const cached = cache ? await cache.get(cache.key(typescriptAdapter.id, typescriptAdapter.version, filePath, fingerprint)) : null;
      if (cached) { this.facts.set(filePath, cached); adapterStats.fromCache++; continue; }
      misses.push(filePath);
    }
    if (misses.length) {
      checkSignal(signal);
      const { facts, session } = await typescriptAdapter.indexFiles({
        files, paths: misses, hashes,
        reuse: { resolver, sourceFileCache: previous?.ts.sourceFileCache ?? this.ts.sourceFileCache, oldProgram: previous?.ts.session?.program }
      });
      this.ts.session = session;
      this.ts.sourceFileCache = previous?.ts.sourceFileCache ?? this.ts.sourceFileCache;
      for (const [filePath, fileFacts] of facts) {
        this.facts.set(filePath, fileFacts);
        adapterStats.extracted++;
        if (cache) await cache.put(cache.key(typescriptAdapter.id, typescriptAdapter.version, filePath, fingerprints.get(filePath)), fileFacts);
      }
    } else if (previous?.ts.session && previous.snapshot.id === this.snapshot.id) {
      this.ts.session = previous.ts.session;
    }
    this.ts.files = files;
  }

  async #buildPerFile(adapter, paths, { previous, cache, signal, adapterStats }) {
    const local = new Map();
    for (const filePath of paths) {
      checkSignal(signal);
      const hash = this.snapshot.entries.get(filePath).hash;
      const key = `${adapter.id}@${adapter.version}:${hash}`;
      this.fingerprints.set(filePath, key);
      const remembered = previous?.localFacts?.get(filePath);
      if (remembered && remembered.key === key) { local.set(filePath, remembered.facts); adapterStats.fromMemory++; continue; }
      const cacheKey = cache ? cache.key(adapter.id, adapter.version, filePath, key) : null;
      const cached = cacheKey ? await cache.get(cacheKey) : null;
      if (cached) { local.set(filePath, cached); adapterStats.fromCache++; continue; }
      const facts = adapter.extractFile(filePath, this.snapshot.contents[filePath]);
      facts.hash = hash;
      local.set(filePath, facts);
      adapterStats.extracted++;
      if (cacheKey) await cache.put(cacheKey, facts);
    }
    this.localFacts ??= new Map();
    for (const [filePath, facts] of local) this.localFacts.set(filePath, { key: this.fingerprints.get(filePath), facts });
    // Cross-file binding resolution is cheap and always recomputed.
    const resolved = adapter.resolveAll(local, { contents: this.snapshot.contents, packages: this.snapshot.packages });
    for (const [filePath, facts] of resolved) this.facts.set(filePath, facts);
  }

  #buildMaps() {
    this.symbols = new Map();
    this.fileSymbols = new Map();
    this.byName = new Map();
    this.callsOut = new Map();
    this.callsIn = new Map();
    this.usesIn = new Map();
    this.usesOut = new Map();
    this.unresolvedByMember = new Map();
    this.importsOut = new Map();
    this.importers = new Map();
    this.supertypes = new Map();
    this.subtypes = new Map();
    this.children = new Map();
    this.propertyDecls = new Map();
    this.propertyRefsByName = new Map();
    this.propertyRefsByTarget = new Map();
    const push = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
    for (const [filePath, facts] of this.facts) {
      const entry = this.snapshot.entries.get(filePath);
      const role = entry?.primary ?? 'source';
      const ids = [];
      for (const symbol of facts.symbols) {
        const record = { ...symbol, role };
        this.symbols.set(symbol.id, record);
        ids.push(symbol.id);
        push(this.byName, symbol.name.toLowerCase(), symbol.id);
        if (symbol.container) push(this.children, symbol.container, symbol.id);
      }
      this.fileSymbols.set(filePath, ids);
      facts.calls.forEach((call, idx) => {
        const ref = { file: filePath, idx };
        push(this.callsOut, call.from, ref);
        if (call.to) push(this.callsIn, call.to, ref);
        for (const candidate of call.candidates ?? []) push(this.callsIn, candidate, ref);
        if (!call.to && call.member) push(this.unresolvedByMember, call.member, ref);
      });
      for (const use of facts.uses ?? []) {
        const record = { file: filePath, ...use };
        push(this.usesIn, use.to, record);
        push(this.usesOut, use.from, record);
      }
      for (const item of facts.imports) {
        push(this.importsOut, filePath, item);
        if (item.resolvedFile) push(this.importers, item.resolvedFile, { file: filePath, ...item });
      }
      for (const edge of facts.heritage) {
        push(this.supertypes, edge.from, edge);
        if (edge.to) push(this.subtypes, edge.to, edge);
      }
      for (const decl of facts.propertyDecls ?? []) push(this.propertyDecls, decl.key, { file: filePath, ...decl });
      (facts.propertyRefs ?? []).forEach((ref, idx) => {
        const handle = { file: filePath, idx };
        if (ref.name) push(this.propertyRefsByName, ref.name, handle);
        for (const target of ref.targets ?? []) push(this.propertyRefsByTarget, target, handle);
      });
    }
    this.importerFiles = new Map([...this.importers].map(([file, list]) => [file, [...new Set(list.map(item => item.file))]]));
    this.#buildDispatch();
  }

  /** Member-level implementation/override candidates derived from the type hierarchy. */
  #buildDispatch() {
    this.implementations = new Map();
    this.overrides = new Map();
    this.superMembers = new Map();
    const membersByName = typeId => {
      const map = new Map();
      for (const childId of this.children.get(typeId) ?? []) {
        const child = this.symbols.get(childId);
        // Constructors and #private members are never dispatched to a subtype.
        if (child && CALLABLE_KINDS.has(child.kind) && child.kind !== 'constructor' && !child.name.startsWith('#')) map.set(child.kind === 'setter' ? `set ${child.name}` : child.name, child);
      }
      return map;
    };
    const allSupertypes = typeId => {
      const result = [];
      const seen = new Set([typeId]);
      const queue = [typeId];
      while (queue.length && result.length < 64) {
        for (const edge of this.supertypes.get(queue.shift()) ?? []) {
          if (!edge.to || seen.has(edge.to)) continue;
          seen.add(edge.to);
          result.push(edge.to);
          queue.push(edge.to);
        }
      }
      return result;
    };
    for (const symbol of this.symbols.values()) {
      // `variable`: an object literal typed with an interface (typescript.mjs).
      if (!['class', 'struct', 'impl', 'variable'].includes(symbol.kind) || !this.supertypes.has(symbol.id)) continue;
      const own = membersByName(symbol.id);
      for (const superId of allSupertypes(symbol.id)) {
        for (const [name, superMember] of membersByName(superId)) {
          const sub = own.get(name);
          if (!sub) continue;
          const map = superMember.kind === 'method-signature' || this.symbols.get(superId)?.kind === 'interface' || this.symbols.get(superId)?.kind === 'trait' ? this.implementations : this.overrides;
          if (!map.has(superMember.id)) map.set(superMember.id, []);
          map.get(superMember.id).push(sub.id);
          if (!this.superMembers.has(sub.id)) this.superMembers.set(sub.id, []);
          this.superMembers.get(sub.id).push(superMember.id);
        }
      }
    }
  }

  /** The constructor declared by a class itself, if any. */
  ownConstructor(classId) {
    return (this.children.get(classId) ?? []).find(id => this.symbols.get(id).kind === 'constructor') ?? null;
  }

  /**
   * Every relation that can run `id`, one record per site:
   *   call        a resolved (or ambiguous) call expression
   *   get/set/jsx/decorator   non-call syntax that runs it
   *   inherited   `new Child()` where Child inherits this constructor
   *   dispatch    a call to a supertype member this one implements or overrides (possible)
   * Uses as a value ('ref') are not included: see valueReferences().
   */
  incoming(id) {
    const symbol = this.symbols.get(id);
    const out = [];
    const calls = (target, extra = {}) => {
      for (const ref of this.callsIn.get(target) ?? []) {
        const call = this.call(ref);
        if (extra.via && isSuperCall(call)) continue; // super.m() runs that very method
        const resolved = call.to === target;
        out.push({ from: call.from, file: ref.file, line: call.line, callee: call.name, kind: 'call', resolution: resolved ? call.resolution : RESOLUTION.AMBIGUOUS, method: call.method, evidence: call.evidence, call, ...extra });
      }
    };
    const uses = (target, extra = {}) => {
      for (const use of this.usesIn.get(target) ?? []) {
        if (use.kind === 'ref') continue;
        out.push({ from: use.from, file: use.file, line: use.line, callee: this.symbols.get(target)?.name, kind: use.kind, resolution: RESOLUTION.RESOLVED, method: use.method ?? 'typescript-checker', evidence: use.evidence ?? EVIDENCE.STATIC, ...extra });
      }
    };
    calls(id);
    uses(id);
    if (symbol?.kind === 'class') {
      const own = this.ownConstructor(id);
      if (own) calls(own);
    }
    if (symbol?.kind === 'constructor') {
      const seen = new Set([symbol.container]);
      const queue = [symbol.container];
      while (queue.length) {
        for (const edge of this.subtypes.get(queue.shift()) ?? []) {
          if (edge.kind !== 'extends' || seen.has(edge.from)) continue;
          seen.add(edge.from);
          if (this.ownConstructor(edge.from)) continue; // it reaches us through super(), which is a call
          calls(edge.from, { kind: 'inherited', method: 'inherited-constructor' });
          queue.push(edge.from);
        }
      }
    }
    for (const superMember of this.superMembers.get(id) ?? []) {
      const extra = { resolution: RESOLUTION.POSSIBLE, method: 'dispatch-through-supertype-member', evidence: EVIDENCE.STATIC, via: superMember };
      calls(superMember, extra);
      uses(superMember, extra);
    }
    return out;
  }

  /** Sites where the function or class is passed as a value (callback, registry entry, DI token). */
  valueReferences(id) { return (this.usesIn.get(id) ?? []).filter(use => use.kind === 'ref'); }

  /**
   * Symbols that run when `id`'s own caller is not visible as a call:
   *   - a named closure runs on behalf of the function that creates it, up to the enclosing class;
   *   - a field initializer runs when the class is constructed.
   */
  enclosingRunners(id) {
    const out = [];
    let symbol = this.symbols.get(id);
    if (symbol?.kind === 'field' && !symbol.static) {
      const own = this.ownConstructor(symbol.container);
      return [own ?? symbol.container].filter(Boolean);
    }
    for (symbol = this.symbols.get(symbol?.container); symbol && !TYPE_KINDS.has(symbol.kind) && symbol.kind !== 'impl' && symbol.kind !== 'module'; symbol = this.symbols.get(symbol.container)) {
      if (CALLABLE_KINDS.has(symbol.kind)) out.push(symbol.id);
    }
    return out;
  }

  // ---------------------------------------------------------------- queries

  call(ref) { return this.facts.get(ref.file)?.calls[ref.idx]; }

  /** A property reference with its file, from a handle in propertyRefsByName / propertyRefsByTarget. */
  propertyRef(handle) {
    const ref = this.facts.get(handle.file)?.propertyRefs?.[handle.idx];
    return ref ? { file: handle.file, ...ref } : null;
  }

  /**
   * Property references by field key (checker-resolved) or by name. By name, each
   * reference keeps its own resolution, so a reference resolved to another
   * declaration is never presented as a reference to this one.
   */
  propertyReferences({ key = null, name = null, limit = 100 } = {}) {
    const handles = key ? (this.propertyRefsByTarget.get(key) ?? []) : (this.propertyRefsByName.get(name) ?? []);
    return { total: handles.length, items: handles.slice(0, limit).map(handle => this.propertyRef(handle)).filter(Boolean), truncated: handles.length > limit };
  }

  symbol(id) { return this.symbols.get(id) ?? null; }

  /** Compact, model-facing symbol description. */
  brief(id) {
    const symbol = this.symbols.get(id);
    if (!symbol) return { id, missing: true };
    return {
      id, name: symbol.name, qualifiedName: symbol.qualifiedName, kind: symbol.kind, language: symbol.language,
      file: symbol.file, lines: [symbol.startLine, symbol.endLine], role: symbol.role,
      ...(symbol.exported !== undefined && symbol.exported !== null ? { exported: symbol.exported } : {}),
      ...(symbol.signature ? { signature: symbol.signature.length > 200 ? `${symbol.signature.slice(0, 199)}…` : symbol.signature } : {})
    };
  }

  enclosingSymbol(filePath, line) {
    let best = null;
    for (const id of this.fileSymbols.get(filePath) ?? []) {
      const symbol = this.symbols.get(id);
      if (symbol.kind === 'module' || symbol.startLine > line || symbol.endLine < line) continue;
      if (!best || (symbol.endLine - symbol.startLine) < (best.endLine - best.startLine)) best = symbol;
    }
    return best ?? this.symbols.get(this.fileSymbols.get(filePath)?.[0]) ?? null;
  }

  findSymbols({ query = '', kind = null, path: pathPrefix = null, exportedOnly = false, includeTests = true, limit = 25, offset = 0 } = {}) {
    const needle = query.trim().toLowerCase();
    const scored = [];
    for (const symbol of this.symbols.values()) {
      if (symbol.kind === 'module' && needle && !symbol.file.toLowerCase().includes(needle)) continue;
      if (kind && symbol.kind !== kind) continue;
      if (pathPrefix && !(symbol.file === pathPrefix || symbol.file.startsWith(pathPrefix.replace(/\/?$/, '/')))) continue;
      if (exportedOnly && symbol.exported !== true) continue;
      if (!includeTests && symbol.role === 'test') continue;
      const name = symbol.name.toLowerCase();
      const qualified = symbol.qualifiedName.toLowerCase();
      let score;
      if (!needle) score = 5;
      else if (name === needle || qualified === needle) score = 0;
      else if (name.startsWith(needle)) score = 1;
      else if (qualified.endsWith(`.${needle}`) || qualified.includes(needle)) score = 2;
      else if (name.includes(needle)) score = 3;
      else if (symbol.kind === 'module' && symbol.file.toLowerCase().includes(needle)) score = 4;
      else continue;
      if (symbol.role === 'test') score += 0.5;
      scored.push([score, symbol]);
    }
    scored.sort((a, b) => a[0] - b[0] || a[1].file.localeCompare(b[1].file) || a[1].startLine - b[1].startLine);
    return { total: scored.length, items: scored.slice(offset, offset + limit).map(([, symbol]) => this.brief(symbol.id)) };
  }

  /** Direct call sites into a symbol, with dispatch-based possible callers and name-only candidates. */
  callers(id, { limit = 50, includeNameOnly = true, includeUses = false } = {}) {
    const symbol = this.symbols.get(id);
    if (!symbol) return null;
    // Accessor reads, JSX and decorators have no argument list; callers that check arguments leave them out.
    const sites = this.incoming(id).filter(site => includeUses || site.kind === 'call' || site.kind === 'inherited')
      .map(({ call, kind, ...site }) => ({ ...site, ...(kind === 'call' ? {} : { kind }) }));
    let nameOnly = { total: 0, sample: [] };
    if (includeNameOnly && CALLABLE_KINDS.has(symbol.kind)) {
      const refs = this.unresolvedByMember.get(symbol.name) ?? [];
      nameOnly = {
        total: refs.length,
        note: 'Unresolved call sites whose callee name matches. Name equality is not evidence of a call relationship; inspect the receiver type before relying on any of these.',
        evidence: EVIDENCE.HEURISTIC,
        sample: refs.slice(0, 10).map(ref => { const call = this.call(ref); return { from: call.from, file: ref.file, line: call.line, callee: call.name, method: call.method }; })
      };
    }
    sites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    return { total: sites.length, items: sites.slice(0, limit), truncated: sites.length > limit, nameOnly };
  }

  callees(id, { limit = 80 } = {}) {
    const items = [];
    const counts = {};
    for (const ref of this.callsOut.get(id) ?? []) {
      const call = this.call(ref);
      counts[call.resolution] = (counts[call.resolution] ?? 0) + 1;
      items.push({ to: call.to, ...(call.candidates ? { candidates: call.candidates } : {}), callee: call.name, file: ref.file, line: call.line, resolution: call.resolution, method: call.method, evidence: call.evidence, consumption: call.consumption, ...(call.dispatch ? { dispatch: call.dispatch } : {}) });
    }
    // Dispatch: a call to an interface/base member may run any implementation.
    for (const item of items) {
      if (!item.to || isSuperCall({ name: item.callee })) continue;
      const impls = [...(this.implementations.get(item.to) ?? []), ...(this.overrides.get(item.to) ?? [])];
      if (impls.length) item.possibleTargets = impls.slice(0, 10);
    }
    const ranked = items.sort((a, b) => (a.to ? 0 : 1) - (b.to ? 0 : 1) || a.line - b.line);
    return { total: items.length, byResolution: counts, items: ranked.slice(0, limit), truncated: items.length > limit };
  }

  /**
   * Bounded reverse traversal over resolved and possible call edges.
   * @returns {{ nodes: Map<id,{depth, via, resolution}>, truncated: boolean }}
   */
  transitiveCallers(startIds, { maxDepth = 3, maxNodes = 400 } = {}) {
    const nodes = new Map(startIds.map(id => [id, { depth: 0, via: null, resolution: RESOLUTION.RESOLVED }]));
    let frontier = [...startIds];
    let truncated = false;
    for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
      const next = [];
      for (const id of frontier) {
        const parentResolution = nodes.get(id).resolution;
        for (const { from, resolution } of this.incoming(id)) {
          // A chain is only as certain as its weakest edge.
          const chain = parentResolution === RESOLUTION.RESOLVED ? resolution : parentResolution;
          // The enclosing runners of a reached closure or field are reached with it, at the same depth.
          for (const [reached, via] of [[from, id], ...this.enclosingRunners(from).map(runner => [runner, from])]) {
            const known = nodes.get(reached);
            // Same depth, stronger evidence: keep the stronger chain.
            if (known) { if (known.depth === depth && known.resolution !== RESOLUTION.RESOLVED && chain === RESOLUTION.RESOLVED) { known.resolution = chain; known.via = via; } continue; }
            if (nodes.size >= maxNodes) { truncated = true; break; }
            nodes.set(reached, { depth, via, resolution: chain });
            next.push(reached);
          }
        }
      }
      frontier = next;
    }
    return { nodes, truncated };
  }

  /**
   * Everything `id` can run directly, one record per site: resolved calls (its named closures
   * included), accessor and JSX uses, and implementations a call may dispatch to (possible).
   */
  outgoing(id) {
    const out = [];
    const visit = (owner, inside) => {
      for (const ref of this.callsOut.get(owner) ?? []) {
        const call = this.call(ref);
        const site = { from: owner, inside, file: ref.file, line: call.line, callee: call.name, kind: 'call', resolution: call.resolution };
        if (!call.to) { out.push({ ...site, to: null, candidates: call.candidates }); continue; }
        out.push({ ...site, to: call.to });
        if (isSuperCall(call)) continue;
        for (const target of [...(this.implementations.get(call.to) ?? []), ...(this.overrides.get(call.to) ?? [])]) out.push({ ...site, to: target, resolution: RESOLUTION.POSSIBLE });
      }
      for (const use of this.usesOut.get(owner) ?? []) out.push({ from: owner, inside, to: use.to, file: use.file, line: use.line, callee: this.symbols.get(use.to)?.name, kind: use.kind, resolution: RESOLUTION.RESOLVED });
      if (CALLABLE_KINDS.has(this.symbols.get(owner)?.kind)) for (const child of this.children.get(owner) ?? []) if (CALLABLE_KINDS.has(this.symbols.get(child).kind)) visit(child, inside ?? this.symbols.get(child).name);
    };
    visit(id, null);
    // Constructing a class runs its field initializers and its own or inherited constructor, not its methods.
    const symbol = this.symbols.get(id);
    const constructed = symbol?.kind === 'class' ? id : symbol?.kind === 'constructor' ? symbol.container : null;
    if (constructed) for (const child of this.children.get(constructed) ?? []) { const field = this.symbols.get(child); if (field.kind === 'field' && !field.static) visit(child, field.name); }
    if (symbol?.kind === 'class') {
      const seen = new Set();
      for (let current = id; current && !seen.has(current);) {
        seen.add(current);
        const own = this.ownConstructor(current);
        if (own) { out.push({ from: id, inside: null, to: own, file: symbol.file, line: symbol.startLine, callee: symbol.name, kind: 'inherited', resolution: RESOLUTION.RESOLVED }); break; }
        current = (this.supertypes.get(current) ?? []).find(edge => edge.kind === 'extends' && edge.to)?.to;
      }
    }
    return out;
  }

  implementationsOf(id) {
    const direct = [...(this.implementations.get(id) ?? []), ...(this.overrides.get(id) ?? [])];
    const subtypes = (this.subtypes.get(id) ?? []).map(edge => edge.from);
    return { members: direct, subtypes };
  }

  supertypesOf(id) {
    return (this.supertypes.get(id) ?? []).map(edge => ({ to: edge.to, name: edge.name, kind: edge.kind, resolution: edge.resolution, method: edge.method, line: edge.line }));
  }

  importersOf(filePath, { transitive = false, limit = 200 } = {}) {
    if (!transitive) return (this.importers.get(filePath) ?? []).map(item => ({ file: item.file, line: item.line, kind: item.kind, names: item.names?.slice(0, 12) }));
    return [...reverseClosure([filePath], this.importerFiles, { limit })].filter(file => file !== filePath);
  }

  importsOf(filePath) {
    return (this.importsOut.get(filePath) ?? []).map(item => ({ specifier: item.specifier, kind: item.kind, line: item.line, resolvedFile: item.resolvedFile ?? null, resolution: item.resolution }));
  }

  /**
   * References to a symbol. TypeScript uses the checker over files that can
   * see the declaration (the file and its transitive importers). Other
   * languages fall back to textual identifier matches, labelled heuristic.
   */
  async references(id, { limit = 200 } = {}) {
    const symbol = this.symbols.get(id);
    if (!symbol) return null;
    const visible = [...reverseClosure([symbol.file], this.importerFiles)];
    if (['typescript', 'javascript'].includes(symbol.language)) {
      const session = await this.typeScriptSession();
      const { references, truncated } = typescriptAdapter.findReferences(session, symbol, visible, { limit });
      return { method: 'typescript-checker', evidence: EVIDENCE.STATIC, searchedFiles: visible.length, total: references.length, truncated, items: references };
    }
    const items = [];
    const pattern = new RegExp(`\\b${symbol.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
    for (const filePath of visible) {
      const lines = (this.snapshot.contents[filePath] ?? '').split('\n');
      for (let index = 0; index < lines.length && items.length < limit; index++) {
        if (pattern.test(lines[index])) items.push({ file: filePath, line: index + 1, role: 'textual-match', from: this.enclosingSymbol(filePath, index + 1)?.id ?? null });
        pattern.lastIndex = 0;
      }
    }
    return { method: 'identifier-text-match-in-importing-files', evidence: EVIDENCE.HEURISTIC, searchedFiles: visible.length, total: items.length, truncated: items.length >= limit, items };
  }

  /** Program-backed session for on-demand semantic queries; built lazily when facts came from cache. */
  async typeScriptSession() {
    if (this.ts.session) return this.ts.session;
    const paths = Object.keys(this.ts.files ?? {}).filter(filePath => /\.(?:[cm]?[jt]sx?)$/i.test(filePath));
    const hashes = new Map(paths.map(filePath => [filePath, this.snapshot.entries.get(filePath)?.hash]));
    const { session } = await typescriptAdapter.indexFiles({ files: this.ts.files, paths: [], hashes, reuse: { resolver: this.ts.resolver, sourceFileCache: this.ts.sourceFileCache } });
    this.ts.session = session;
    return session;
  }

  packageOf(filePath) {
    const pkg = packageFor(this.snapshot.packages, filePath);
    return pkg ? { name: pkg.name, dir: pkg.dir, ecosystem: pkg.ecosystem } : null;
  }

  isTestSymbol(id) {
    const symbol = this.symbols.get(id);
    return !!symbol && symbol.role === 'test';
  }

  /** Index summary for tool output. */
  summary() {
    const byKind = {};
    for (const symbol of this.symbols.values()) byKind[symbol.kind] = (byKind[symbol.kind] ?? 0) + 1;
    const calls = { total: 0, byResolution: {}, byLanguage: {} };
    const imports = { total: 0, byResolution: {} };
    const propertyRefs = { total: 0, byResolution: {}, languages: ['typescript', 'javascript'] };
    for (const facts of this.facts.values()) {
      for (const call of facts.calls) {
        calls.total++;
        calls.byResolution[call.resolution] = (calls.byResolution[call.resolution] ?? 0) + 1;
        const lang = calls.byLanguage[facts.language] ??= {};
        lang[call.resolution] = (lang[call.resolution] ?? 0) + 1;
      }
      for (const item of facts.imports) {
        imports.total++;
        imports.byResolution[item.resolution] = (imports.byResolution[item.resolution] ?? 0) + 1;
      }
      for (const ref of facts.propertyRefs ?? []) {
        propertyRefs.total++;
        const bucket = ref.basis ? `unresolved:${ref.basis}` : ref.resolution;
        propertyRefs.byResolution[bucket] = (propertyRefs.byResolution[bucket] ?? 0) + 1;
      }
    }
    return {
      schema: INDEX_SCHEMA, snapshot: this.snapshot.id,
      files: this.facts.size, symbols: this.symbols.size, byKind, calls, imports, propertyRefs,
      typeHierarchyEdges: [...this.supertypes.values()].reduce((sum, list) => sum + list.length, 0),
      dispatchCandidates: { implementations: this.implementations.size, overrides: this.overrides.size },
      unsupportedFiles: this.unsupportedFiles.length,
      stats: this.stats
    };
  }
}

export { moduleSymbolId };
