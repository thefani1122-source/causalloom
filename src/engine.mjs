/**
 * CausalLoom engine: the stable internal API behind the CLI and MCP server.
 *
 * Owns, per repository:
 *   - the current snapshot (re-taken on refresh; identity is content-based),
 *   - the code index (rebuilt incrementally from the previous one + disk cache),
 *   - change sets keyed by (base, head, snapshot),
 *   - the source-to-effect taint analysis (built lazily, TS/JS only),
 *   - review coverage: which units/symbols the agent has expanded.
 *
 * Nothing here writes to the repository. The facts cache lives outside it.
 */
import { analyzeFiles } from './analyzer.mjs';
import { analyzeChange, packagePublicFiles } from './change/changeset.mjs';
import { snapshotAtRevision, WORKTREE } from './change/git-revisions.mjs';
import { computeImpact } from './change/impact.mjs';
import { FactsCache } from './intel/cache.mjs';
import { CodeIndex } from './intel/code-index.mjs';
import { loadAdapters } from './languages/registry.mjs';
import { describeSnapshot, takeSnapshot } from './snapshot.mjs';
import { readProjectConfig } from './workspace.mjs';

const MAX_CHANGE_SETS = 8;

export class Engine {
  /**
   * @param {string} root repository root
   * @param {{ cacheDir?: string|false, maxRevisionIndexes?: number }} options
   *   cacheDir=false keeps everything in memory. maxRevisionIndexes bounds how many committed
   *   revisions stay indexed in memory (each costs about as much as the working-tree index; on a
   *   2,400-file TypeScript repository that is over 1 GB). Default 2: the base and head of one PR.
   */
  constructor(root, { cacheDir, maxRevisionIndexes = 2 } = {}) {
    this.root = root;
    this.cache = new FactsCache({ root: cacheDir, repository: root });
    this.index = null;
    this.revisionIndexes = new Map();
    this.maxRevisionIndexes = Math.max(1, maxRevisionIndexes);
    this.changeSets = new Map();
    this.taint = null;
    this.coverage = new Map();
    this.adapters = null;
    this.refreshing = null;
    this.changeSetCounter = 0;
    this.staleChangeSets = new Set();
    this.evictedChangeSets = new Set();
    this.hypotheses = new Map();
    this.hypothesisCounter = 0;
  }

  async adapterMap() {
    if (!this.adapters) this.adapters = await loadAdapters();
    return this.adapters;
  }

  /** Re-snapshot the working tree and update the index incrementally. Concurrent callers share one refresh. */
  async refresh({ signal } = {}) {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const snapshot = await takeSnapshot(this.root, { previous: this.index?.snapshot });
      if (this.index && this.index.snapshot.id === snapshot.id) return this.index;
      const previous = this.index;
      const index = await CodeIndex.build(snapshot, { previous, cache: this.cache, signal });
      this.index = index;
      this.publicFiles = packagePublicFiles(index);
      if (previous && previous.snapshot.id !== snapshot.id) {
        // Change sets whose head is the working tree are stale now; committed heads are not.
        for (const [key, changeSet] of this.changeSets) if (changeSet.comparison.head.ref === WORKTREE) { this.changeSets.delete(key); this.staleChangeSets.add(changeSet.id); }
        this.taint = null;
      }
      return index;
    })();
    try { return await this.refreshing; } finally { this.refreshing = null; }
  }

  /** Index of a committed revision (head of a PR) without touching the working tree. */
  async indexAtRevision(revision) {
    if (this.revisionIndexes.has(revision)) {
      const hit = this.revisionIndexes.get(revision);
      this.revisionIndexes.delete(revision);
      this.revisionIndexes.set(revision, hit);
      return hit;
    }
    while (this.revisionIndexes.size >= this.maxRevisionIndexes) this.revisionIndexes.delete(this.revisionIndexes.keys().next().value);
    const snapshot = snapshotAtRevision(this.root, revision);
    const index = await CodeIndex.build(snapshot, { cache: this.cache, previous: this.index });
    this.revisionIndexes.set(revision, index);
    return index;
  }

  async changeSet({ base, head = WORKTREE, useMergeBase = true } = {}) {
    const workingIndex = await this.refresh();
    const index = head === WORKTREE ? workingIndex : await this.indexAtRevision(head);
    const key = `${base ?? ''}\0${head}\0${useMergeBase}\0${index.snapshot.id}`;
    if (this.changeSets.has(key)) return { changeSet: this.changeSets.get(key), index };
    const { byLanguage } = await this.adapterMap();
    const changeSet = analyzeChange({ root: this.root, index, adapters: byLanguage, base, head, useMergeBase });
    changeSet.id = `c${++this.changeSetCounter}`;
    Object.defineProperty(changeSet, 'index', { value: index, enumerable: false });
    this.changeSets.set(key, changeSet);
    // A change set keeps its head index alive, so the number kept is bounded too.
    while (this.changeSets.size > MAX_CHANGE_SETS) {
      const [oldestKey, oldest] = this.changeSets.entries().next().value;
      this.changeSets.delete(oldestKey);
      this.evictedChangeSets.add(oldest.id);
    }
    return { changeSet, index };
  }

  /** Most recent change set (for tools that accept a unit id without base/head). */
  latestChangeSet() {
    return [...this.changeSets.values()].at(-1) ?? null;
  }

  findChangeSet(id) {
    const found = [...this.changeSets.values()].find(changeSet => changeSet.id === id) ?? null;
    if (!found && this.evictedChangeSets.has(id)) throw new Error(`Change set ${id} was dropped from memory (only the ${MAX_CHANGE_SETS} most recent are kept); call analyze_change again.`);
    if (!found && this.staleChangeSets.has(id)) throw new Error(`Change set ${id} described the working tree before it changed; call analyze_change again for a current change set.`);
    return found;
  }

  async impact(index, changeSet, targets, options = {}) {
    const changedFiles = new Set(changeSet?.files.map(file => file.path) ?? []);
    const publicFiles = index === this.index ? this.publicFiles : packagePublicFiles(index);
    return computeImpact(index, targets, { ...options, changedFiles, publicFiles });
  }

  /**
   * Legacy source-to-effect analysis (TS/JS). With `symbolIds` the analysis is
   * scoped to a bounded neighbourhood (the targets' files, the files of their
   * callers up to 3 levels, and the files those import directly), because the
   * whole-program analyzer is too slow for large repositories. The scope is
   * returned with the result so callers can say what was not analyzed.
   */
  async taintAnalysis({ symbolIds = null, maxFiles = 160 } = {}) {
    const index = await this.refresh();
    const isCode = filePath => /\.(?:[cm]?[jt]sx?)$/i.test(filePath);
    let scope = null;
    let truncated = false;
    if (symbolIds?.length) {
      const selected = new Set();
      const add = filePath => {
        if (!filePath || !isCode(filePath) || selected.has(filePath)) return;
        if (selected.size >= maxFiles) { truncated = true; return; }
        selected.add(filePath);
      };
      const ids = symbolIds.filter(id => index.symbols.has(id));
      for (const id of ids) add(index.symbols.get(id).file);
      const { nodes } = index.transitiveCallers(ids, { maxDepth: 3, maxNodes: 300 });
      const byDepth = [...nodes].sort((a, b) => a[1].depth - b[1].depth);
      for (const [id] of byDepth) add(index.symbols.get(id)?.file);
      for (const filePath of [...selected]) for (const item of index.importsOut.get(filePath) ?? []) add(item.resolvedFile);
      scope = [...selected].sort();
    }
    const key = scope ? scope.join('\0') : '*';
    if (this.taint?.snapshot !== index.snapshot.id) this.taint = { snapshot: index.snapshot.id, results: new Map() };
    if (this.taint.results.has(key)) return this.taint.results.get(key);
    const config = await readProjectConfig(this.root);
    const files = {};
    const wanted = scope ? new Set(scope) : null;
    for (const [filePath, content] of Object.entries(index.snapshot.contents)) {
      if (isCode(filePath) ? (!wanted || wanted.has(filePath)) : /(?:tsconfig[^/]*|jsconfig[^/]*|package)\.json$/.test(filePath)) files[filePath] = content;
    }
    const started = performance.now();
    const analysis = analyzeFiles(files, { config, snapshot: index.snapshot.id });
    const result = Object.assign(analysis, {
      scope: scope ? { files: scope.length, truncated, maxFiles, basis: 'target files, files of callers up to 3 levels, and their direct imports' } : { files: 'all', truncated: false },
      elapsedMs: Math.round(performance.now() - started)
    });
    if (this.taint.results.size > 8) this.taint.results.delete(this.taint.results.keys().next().value);
    this.taint.results.set(key, result);
    return result;
  }

  /** Record that the agent expanded an item (for review coverage). */
  markExplored(kind, id, detail = {}) {
    const key = `${kind}:${id}`;
    const existing = this.coverage.get(key);
    this.coverage.set(key, { kind, id, count: (existing?.count ?? 0) + 1, last: new Date().toISOString(), ...detail });
  }

  describe() {
    return this.index ? describeSnapshot(this.index.snapshot) : null;
  }
}

/** One engine per repository root per process. */
const engines = new Map();
export function engineFor(root, options) {
  const key = `${root}\0${options?.cacheDir ?? ''}`;
  if (!engines.has(key)) engines.set(key, new Engine(root, options));
  return engines.get(key);
}
