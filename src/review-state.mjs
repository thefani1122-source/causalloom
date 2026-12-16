/**
 * Review state (hypotheses and coverage) persisted across MCP server restarts.
 *
 * State belongs to an exact identity and is never restored onto anything else:
 * - a change set is identified by its effective base commit (the merge base when one was
 *   used) and its head (a commit, or the working tree); the file also records the head snapshot id
 *   (for a committed head it follows from the commit; for the working tree it is a hash of
 *   every path and content hash). State saved for a different head snapshot is not
 *   restored: it is moved aside as `*.stale-<snapshot>.json` and reported.
 * - hypotheses recorded without a change set belong to the working-tree snapshot id.
 *
 * Files live next to the facts cache, outside the repository, in a directory only the user can
 * read (0700, files 0600), and are written atomically (temporary file, then rename). An
 * unreadable or foreign file is ignored and reported, not trusted.
 *
 * Several processes (two MCP servers on one repository) may save the same change set. A save
 * takes a lock file, reads what is on disk, merges and writes: hypotheses are merged by their
 * random `uid` (the more recently updated record wins), coverage entries by kind and id. State
 * saved for a different head snapshot is never merged: it is moved aside as stale first. A lock
 * older than LOCK_STALE_MS (a crashed writer) is broken. If the lock cannot be taken in time the
 * save still happens, without the merge, and `stats.unmergedWrites` counts it. A running server
 * does not see another server's hypotheses until it restores the change set again.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

export const REVIEW_STATE_SCHEMA = 'causalloom.review-state.v1';

const sha = value => createHash('sha256').update(value).digest('hex');
export const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_000;
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** A key that identifies one hypothesis across processes (older files have no uid). */
const hypothesisKey = item => item.uid ?? `legacy:${item.id}:${item.created}`;

/** Merge two saved states of the same identity: union, newer record wins. */
export function mergeReviewState(onDisk, mine) {
  const hypotheses = new Map();
  for (const item of [...(onDisk.hypotheses ?? []), ...(mine.hypotheses ?? [])]) {
    const key = hypothesisKey(item);
    const current = hypotheses.get(key);
    if (!current || String(item.updated ?? '') >= String(current.updated ?? '')) hypotheses.set(key, item);
  }
  const coverage = new Map();
  for (const entry of [...(onDisk.coverage ?? []), ...(mine.coverage ?? [])]) {
    const key = `${entry.kind}:${entry.id}`;
    const current = coverage.get(key);
    coverage.set(key, current ? { ...current, ...entry, count: Math.max(current.count ?? 0, entry.count ?? 0), last: [current.last, entry.last].filter(Boolean).sort().at(-1) } : entry);
  }
  return { hypotheses: [...hypotheses.values()], coverage: [...coverage.values()] };
}

export class ReviewStateStore {
  /** @param {{ dir: string|null, repository: string }} options dir=null disables persistence */
  constructor({ dir, repository }) {
    this.dir = dir;
    this.repository = path.resolve(repository);
    this.enabled = Boolean(dir);
    this.stats = { writes: 0, writeErrors: 0, restored: 0, stale: 0, unreadable: 0, merged: 0, unmergedWrites: 0, locksBroken: 0, pruned: 0 };
    this.pruned = false;
  }

  /** Identity of a change set that survives a restart (its handle `c1` does not). */
  static changeSetIdentity(changeSet) {
    return {
      kind: 'change-set',
      base: changeSet.comparison.base.effective,
      head: changeSet.comparison.head.commit ?? 'WORKTREE',
      headSnapshot: changeSet.index?.snapshot.id ?? null
    };
  }

  static snapshotIdentity(snapshotId) {
    return { kind: 'snapshot', headSnapshot: snapshotId };
  }

  #file(identity) {
    // The snapshot is not part of the file name for change sets, so a stale file is found and reported.
    const key = identity.kind === 'change-set' ? [identity.kind, identity.base, identity.head].join('\0') : [identity.kind, identity.headSnapshot].join('\0');
    return path.join(this.dir, `${identity.kind}-${sha(key).slice(0, 24)}.json`);
  }

  /**
   * @returns {{ status: 'restored'|'none'|'stale'|'unreadable'|'disabled', state?: object, detail?: object }}
   */
  load(identity) {
    if (!this.enabled) return { status: 'disabled' };
    const file = this.#file(identity);
    if (!existsSync(file)) return { status: 'none' };
    let saved;
    try {
      saved = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      this.stats.unreadable++;
      return { status: 'unreadable', detail: { file, reason: error.message } };
    }
    if (saved?.schema !== REVIEW_STATE_SCHEMA || saved.repository !== this.repository) {
      this.stats.unreadable++;
      return { status: 'unreadable', detail: { file, reason: `schema ${saved?.schema} for ${saved?.repository}` } };
    }
    const same = ['kind', 'base', 'head', 'headSnapshot'].every(key => (saved.identity?.[key] ?? null) === (identity[key] ?? null));
    if (!same) {
      this.stats.stale++;
      const keptAt = file.replace(/\.json$/, `.stale-${String(saved.identity?.headSnapshot ?? 'unknown').slice(0, 12)}.json`);
      try { renameSync(file, keptAt); } catch { /* left in place; it will be overwritten by the next save */ }
      return { status: 'stale', detail: { savedSnapshot: saved.identity?.headSnapshot ?? null, currentSnapshot: identity.headSnapshot, savedAt: saved.savedAt, keptAt } };
    }
    this.stats.restored++;
    return { status: 'restored', state: saved };
  }

  #lock(file) {
    const lock = `${file}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        writeFileSync(lock, `${process.pid} ${Date.now()}`, { flag: 'wx', mode: 0o600 });
        return () => rmSync(lock, { force: true });
      } catch (error) {
        if (error.code !== 'EEXIST') return null;
        try {
          if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmSync(lock, { force: true }); this.stats.locksBroken++; continue; }
        } catch { continue; }
        if (Date.now() > deadline) return null;
        sleep(25);
      }
    }
  }

  #readSame(file, identity) {
    if (!existsSync(file)) return null;
    let saved;
    try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
    if (saved?.schema !== REVIEW_STATE_SCHEMA || saved.repository !== this.repository) return null;
    const same = ['kind', 'base', 'head', 'headSnapshot'].every(key => (saved.identity?.[key] ?? null) === (identity[key] ?? null));
    if (same) return saved;
    // Never merge across snapshots: keep the other snapshot's state aside, as load() does.
    this.stats.stale++;
    try { renameSync(file, file.replace(/\.json$/, `.stale-${String(saved.identity?.headSnapshot ?? 'unknown').slice(0, 12)}.json`)); } catch { /* overwritten below */ }
    return null;
  }

  save(identity, { hypotheses, coverage, handle }) {
    if (!this.enabled) return false;
    const file = this.#file(identity);
    let temporary = null;
    let unlock = null;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try { chmodSync(this.dir, 0o700); } catch { /* not ours to change */ }
      if (!this.pruned) { this.pruned = true; this.prune(); }
      unlock = this.#lock(file);
      let state = { hypotheses, coverage };
      if (unlock) {
        const onDisk = this.#readSame(file, identity);
        if (onDisk) { state = mergeReviewState(onDisk, state); this.stats.merged++; }
      } else this.stats.unmergedWrites++;
      const body = { schema: REVIEW_STATE_SCHEMA, repository: this.repository, identity, savedAt: new Date().toISOString(), handle, hypotheses: state.hypotheses, coverage: state.coverage };
      temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(temporary, JSON.stringify(body), { mode: 0o600 });
      renameSync(temporary, file);
      temporary = null;
      this.stats.writes++;
      return true;
    } catch {
      this.stats.writeErrors++;
      if (temporary) rmSync(temporary, { force: true });
      return false;
    } finally {
      unlock?.();
    }
  }

  /** Remove leftovers of interrupted writes (temporary files, dead locks) and old stale state. */
  prune({ maxStaleAgeMs = 30 * 24 * 3600 * 1000, maxTempAgeMs = 3600 * 1000 } = {}) {
    if (!this.enabled) return { removed: 0 };
    let removed = 0;
    let names = [];
    try { names = readdirSync(this.dir); } catch { return { removed }; }
    const now = Date.now();
    for (const name of names) {
      const full = path.join(this.dir, name);
      let age;
      try { age = now - statSync(full).mtimeMs; } catch { continue; }
      const old = (name.endsWith('.tmp') && age > maxTempAgeMs) || (name.endsWith('.lock') && age > LOCK_STALE_MS) || (/\.stale-[^.]*\.json$/.test(name) && age > maxStaleAgeMs);
      if (old) { rmSync(full, { force: true }); removed++; }
    }
    this.stats.pruned += removed;
    return { removed };
  }
}
