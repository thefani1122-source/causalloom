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
 * Files live next to the facts cache, outside the repository, and are written atomically
 * (temporary file, then rename). An unreadable or foreign file is ignored and reported, not
 * trusted. Two processes writing the same file is last-writer-wins.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

export const REVIEW_STATE_SCHEMA = 'causalloom.review-state.v1';

const sha = value => createHash('sha256').update(value).digest('hex');

export class ReviewStateStore {
  /** @param {{ dir: string|null, repository: string }} options dir=null disables persistence */
  constructor({ dir, repository }) {
    this.dir = dir;
    this.repository = path.resolve(repository);
    this.enabled = Boolean(dir);
    this.stats = { writes: 0, writeErrors: 0, restored: 0, stale: 0, unreadable: 0 };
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

  save(identity, { hypotheses, coverage, handle }) {
    if (!this.enabled) return false;
    const file = this.#file(identity);
    const body = { schema: REVIEW_STATE_SCHEMA, repository: this.repository, identity, savedAt: new Date().toISOString(), handle, hypotheses, coverage };
    try {
      mkdirSync(this.dir, { recursive: true });
      const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(temporary, JSON.stringify(body));
      renameSync(temporary, file);
      this.stats.writes++;
      return true;
    } catch {
      this.stats.writeErrors++;
      return false;
    }
  }
}
