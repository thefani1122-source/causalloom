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
import path from 'node:path';
import { analyzeFiles } from './analyzer.mjs';
import { analyzeChange, packagePublicFiles } from './change/changeset.mjs';
import { checkedOut, snapshotAtRevision, WORKTREE } from './change/git-revisions.mjs';
import { computeImpact } from './change/impact.mjs';
import { analyzeFieldChanges } from './change/fields.mjs';
import { analyzeAsyncChanges } from './change/async-diff.mjs';
import { forgetLinks } from './intel/links.mjs';
import { FactsCache } from './intel/cache.mjs';
import { CodeIndex } from './intel/code-index.mjs';
import { loadAdapters } from './languages/registry.mjs';
import { describeSnapshot, takeSnapshot } from './snapshot.mjs';
import { readProjectConfig } from './workspace.mjs';
import { ReviewStateStore } from './review-state.mjs';
import { SemanticService } from './semantic/lsp-service.mjs';

const MAX_CHANGE_SETS = 8;

export class Engine {
  /**
   * @param {string} root repository root
   * @param {{ cacheDir?: string|false, maxRevisionIndexes?: number }} options
   *   cacheDir=false keeps everything in memory. maxRevisionIndexes bounds how many committed
   *   revisions stay indexed in memory (each costs about as much as the working-tree index; on a
   *   2,400-file TypeScript repository that is over 1 GB). Default 2: the base and head of one PR.
   *   semantic: options for the opt-in Pyright / rust-analyzer service (default: CAUSALLOOM_SEMANTIC).
   */
  constructor(root, { cacheDir, maxRevisionIndexes = 2, semantic = {}, linked = null } = {}) {
    this.root = root;
    this.linkedDirectories = linked;
    this.cache = new FactsCache({ root: cacheDir, repository: root });
    this.reviewState = new ReviewStateStore({ dir: this.cache.reviewStateDir, repository: root });
    this.restoredSnapshots = new Set();
    this.lastSnapshotRestore = null;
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
    this.semantic = new SemanticService({ root, cacheDir: this.cache.dir, ...semantic });
  }

  /** Stop language servers started by the semantic service. */
  async close() { await this.pruning; await this.semantic.close(); }

  /**
   * Opt-in semantic second opinion (Pyright / rust-analyzer) for Python/Rust symbols.
   * Never changes the index; answers are returned next to CausalLoom's own.
   */
  async semanticEvidence({ changeSet = null, symbolIds, signal = null, maxQueries } = {}) {
    const index = changeSet?.index ?? await this.refresh();
    const changedLines = new Map();
    for (const [file, info] of changeSet?.hunksByFile ?? []) {
      changedLines.set(file, (info.hunks ?? []).map(hunk => (hunk.newCount === 0 ? [Math.max(1, hunk.newStart), Math.max(1, hunk.newStart)] : [hunk.newStart, hunk.newStart + hunk.newCount - 1])));
    }
    return this.semantic.analyze({ index, symbolIds, changedLines, signal, ...(maxQueries ? { maxQueries } : {}) });
  }

  async adapterMap() {
    return loadAdapters(this.index ? new Set([...this.index.snapshot.entries.values()].map(entry => entry.language)) : null);
  }

  /** Re-snapshot the working tree and update the index incrementally. Concurrent callers share one refresh. */
  /** Named ends (routes, requests, events) of other checkouts the user listed in CAUSALLOOM_WITH; a path in the repository cannot add one. */
  async #linkedRoots() {
    const roots = (this.linkedDirectories ?? (process.env.CAUSALLOOM_WITH ?? '').split(path.delimiter)).filter(Boolean).map(dir => path.resolve(this.root, dir)).filter(dir => dir !== this.root);
    const linked = [];
    for (const root of new Set(roots)) linked.push({ label: path.relative(this.root, root).split(path.sep).join('/'), snapshot: await takeSnapshot(root, { previous: this.linked?.find(item => item.snapshot.root === root)?.snapshot }) });
    return linked;
  }

  async refresh({ signal } = {}) {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const snapshot = await takeSnapshot(this.root, { previous: this.index?.snapshot });
      const linked = await this.#linkedRoots();
      const sameLinks = linked.map(item => item.snapshot.id).join() === (this.linked ?? []).map(item => item.snapshot.id).join();
      this.linked = linked;
      if (this.index && this.index.snapshot.id === snapshot.id) {
        if (!sameLinks) { this.index.linked = linked; forgetLinks(this.index); }
        this.index.snapshot.git = snapshot.git; // a commit changes this without changing a file
        return this.index;
      }
      const previous = this.index;
      const index = await CodeIndex.build(snapshot, { previous, cache: this.cache, signal });
      index.linked = linked;
      this.index = index;
      // Retention: once per engine, in the background, remove cache entries unused for 30 days and
      // temporary files of interrupted writes. A failure here changes nothing for the review.
      if (!this.pruning) this.pruning = this.cache.prune().catch(() => ({ removed: 0 }));
      this.publicFiles = packagePublicFiles(index);
      this.#restoreSnapshot(snapshot.id);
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
    const index = head === WORKTREE || checkedOut(this.root, head) ? workingIndex : await this.indexAtRevision(head);
    const key = `${base ?? ''}\0${head}\0${useMergeBase}\0${index.snapshot.id}`;
    if (this.changeSets.has(key)) return { changeSet: this.changeSets.get(key), index };
    const { byLanguage } = await this.adapterMap();
    const changeSet = analyzeChange({ root: this.root, index, adapters: byLanguage, base, head, useMergeBase });
    changeSet.id = `c${++this.changeSetCounter}`;
    Object.defineProperty(changeSet, 'index', { value: index, enumerable: false });
    Object.defineProperty(changeSet, 'coverage', { value: new Map(), enumerable: false });
    this.changeSets.set(key, changeSet);
    changeSet.reviewState = this.#restoreChangeSet(changeSet);
    // A change set keeps its head index alive, so the number kept is bounded too.
    while (this.changeSets.size > MAX_CHANGE_SETS) {
      const [oldestKey, oldest] = this.changeSets.entries().next().value;
      this.changeSets.delete(oldestKey);
      this.evictedChangeSets.add(oldest.id);
    }
    return { changeSet, index };
  }

  /**
   * Field (property) changes of a change set with base and head references.
   * Computed once per change set; the base side runs a bounded checker pass.
   */
  async fieldChanges(changeSet) {
    if (!changeSet.fieldAnalysis) {
      const { byLanguage } = await this.adapterMap();
      const promise = analyzeFieldChanges({ changeSet, index: changeSet.index, adapters: byLanguage });
      Object.defineProperty(changeSet, 'fieldAnalysis', { value: promise, enumerable: false, configurable: true });
      promise.catch(() => { delete changeSet.fieldAnalysis; });
    }
    return changeSet.fieldAnalysis;
  }

  /** Async behaviour changes of a change set's modified TS/JS functions (computed once). */
  asyncChanges(changeSet) {
    if (!changeSet.asyncAnalysis) Object.defineProperty(changeSet, 'asyncAnalysis', { value: analyzeAsyncChanges({ changeSet, index: changeSet.index }), enumerable: false });
    return changeSet.asyncAnalysis;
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
  markExplored(kind, id, detail = {}, changeSet = null) {
    const key = `${kind}:${id}`;
    const existing = this.coverage.get(key);
    const entry = { kind, id, count: (existing?.count ?? 0) + 1, last: new Date().toISOString(), ...detail };
    this.coverage.set(key, entry);
    if (changeSet?.coverage) {
      // Unit keys carry the session handle (c1:u3); stored without it so they survive a restart.
      const scopedId = kind === 'unit' ? id.slice(id.indexOf(':') + 1) : id;
      changeSet.coverage.set(`${kind}:${scopedId}`, { ...entry, id: scopedId });
      this.persistReviewState(changeSet);
    }
  }

  /** Record (or update) a hypothesis and persist it with its change set or snapshot. */
  saveHypothesis(record) {
    this.hypotheses.set(record.id, record);
    const changeSet = record.changeSetId ? this.findChangeSetQuietly(record.changeSetId) : null;
    if (changeSet) this.persistReviewState(changeSet);
    else if (this.index) this.#persistSnapshotState(this.index.snapshot.id);
  }

  findChangeSetQuietly(id) {
    return [...this.changeSets.values()].find(changeSet => changeSet.id === id) ?? null;
  }

  persistReviewState(changeSet) {
    const hypotheses = [...this.hypotheses.values()].filter(item => item.changeSetId === changeSet.id).map(item => ({ ...item, changeSetId: null }));
    this.reviewState.save(ReviewStateStore.changeSetIdentity(changeSet), { hypotheses, coverage: [...changeSet.coverage.values()], handle: changeSet.id });
  }

  #persistSnapshotState(snapshotId) {
    const hypotheses = [...this.hypotheses.values()].filter(item => !item.changeSetId && item.snapshot === snapshotId);
    this.reviewState.save(ReviewStateStore.snapshotIdentity(snapshotId), { hypotheses, coverage: [], handle: null });
  }

  #adoptHypothesis(saved, changeSetId) {
    let id = saved.id;
    if (this.hypotheses.has(id)) id = `h${++this.hypothesisCounter}`;
    const number = Number(/^h(\d+)$/.exec(id)?.[1] ?? 0);
    if (number > this.hypothesisCounter) this.hypothesisCounter = number;
    const record = { ...saved, id, changeSetId, restored: { from: 'disk', ...(id !== saved.id ? { previousId: saved.id } : {}) } };
    this.hypotheses.set(id, record);
    return record;
  }

  #restoreChangeSet(changeSet) {
    const result = this.reviewState.load(ReviewStateStore.changeSetIdentity(changeSet));
    if (result.status !== 'restored') return { status: result.status, ...(result.detail ? { detail: result.detail } : {}) };
    const { state } = result;
    for (const saved of state.hypotheses ?? []) this.#adoptHypothesis(saved, changeSet.id);
    for (const entry of state.coverage ?? []) {
      changeSet.coverage.set(`${entry.kind}:${entry.id}`, entry);
      const globalId = entry.kind === 'unit' ? `${changeSet.id}:${entry.id}` : entry.id;
      const existing = this.coverage.get(`${entry.kind}:${globalId}`);
      this.coverage.set(`${entry.kind}:${globalId}`, { ...entry, id: globalId, count: (existing?.count ?? 0) + entry.count, restored: true });
    }
    return { status: 'restored', savedAt: state.savedAt, previousHandle: state.handle, hypotheses: state.hypotheses?.length ?? 0, coverage: state.coverage?.length ?? 0 };
  }

  /** Hypotheses recorded without a change set come back only onto the identical snapshot. */
  #restoreSnapshot(snapshotId) {
    if (this.restoredSnapshots.has(snapshotId)) return;
    this.restoredSnapshots.add(snapshotId);
    const result = this.reviewState.load(ReviewStateStore.snapshotIdentity(snapshotId));
    if (result.status === 'restored') for (const saved of result.state.hypotheses ?? []) this.#adoptHypothesis(saved, null);
    this.lastSnapshotRestore = { snapshot: snapshotId, status: result.status, ...(result.status === 'restored' ? { hypotheses: result.state.hypotheses?.length ?? 0, savedAt: result.state.savedAt } : {}) };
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
