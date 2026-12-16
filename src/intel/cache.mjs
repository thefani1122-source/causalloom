/**
 * Persistent, crash-safe facts cache.
 *
 * Entries are content-addressed: the key is derived from the adapter id and
 * version, the file path and its dependency fingerprint, so an entry is never
 * rewritten — a changed file simply produces a new key. Writes go to a
 * temporary file and are renamed into place, so an interrupted indexing run
 * leaves either a complete entry or none. A corrupt or truncated entry (or one
 * whose embedded key does not match) is treated as a miss and recomputed.
 *
 * The cache lives outside the analyzed repository by default
 * (CAUSALLOOM_CACHE_DIR or ~/.cache/causalloom), keeping analysis read-only
 * with respect to the repository.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync, constants as zlibConstants } from 'node:zlib';

export const CACHE_FORMAT = 'causalloom.facts-cache.v1';

export function defaultCacheRoot() {
  if (process.env.CAUSALLOOM_CACHE_DIR) return path.resolve(process.env.CAUSALLOOM_CACHE_DIR);
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'causalloom');
}

export class FactsCache {
  /**
   * @param {{ root?: string|false, repository: string }} options
   *   root=false disables persistence (memory-only).
   */
  constructor({ root, repository }) {
    this.enabled = root !== false;
    this.repoKey = createHash('sha256').update(path.resolve(repository)).digest('hex').slice(0, 16);
    this.dir = this.enabled ? path.join(root ?? defaultCacheRoot(), 'v1', this.repoKey) : null;
    this.reviewStateDir = this.enabled ? path.join(root ?? defaultCacheRoot(), 'review-state', 'v1', this.repoKey) : null;
    this.stats = { hits: 0, misses: 0, writes: 0, corrupt: 0, writeErrors: 0 };
  }

  key(adapterId, adapterVersion, filePath, fingerprint) {
    return createHash('sha256').update([CACHE_FORMAT, adapterId, adapterVersion, filePath, fingerprint].join('\0')).digest('hex').slice(0, 40);
  }

  #entryPath(key) { return path.join(this.dir, 'facts', key.slice(0, 2), `${key}.json.gz`); }

  async get(key) {
    if (!this.enabled) { this.stats.misses++; return null; }
    let buffer;
    try { buffer = await readFile(this.#entryPath(key)); } catch { this.stats.misses++; return null; }
    try {
      const entry = JSON.parse(gunzipSync(buffer).toString('utf8'));
      if (entry?.format !== CACHE_FORMAT || entry.key !== key) throw new Error('key mismatch');
      this.stats.hits++;
      return entry.facts;
    } catch {
      // Truncated or corrupt entry: discard it and recompute.
      this.stats.corrupt++;
      this.stats.misses++;
      await rm(this.#entryPath(key), { force: true }).catch(() => {});
      return null;
    }
  }

  async put(key, facts) {
    if (!this.enabled) return;
    const target = this.#entryPath(key);
    const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const body = gzipSync(JSON.stringify({ format: CACHE_FORMAT, key, facts }), { level: zlibConstants.Z_BEST_SPEED });
      await writeFile(temp, body, { flag: 'wx', mode: 0o600 });
      await rename(temp, target);
      this.stats.writes++;
    } catch {
      this.stats.writeErrors++;
      await rm(temp, { force: true }).catch(() => {});
    }
  }

  /**
   * Remove leftovers of interrupted writes (temporary files older than `maxTempAgeMs`, so another
   * process's write in progress is left alone) and entries not rewritten for `maxAgeMs`.
   */
  async prune({ maxAgeMs = 30 * 24 * 3600 * 1000, maxTempAgeMs = 3600 * 1000 } = {}) {
    if (!this.enabled) return { removed: 0 };
    let removed = 0;
    const factsDir = path.join(this.dir, 'facts');
    let shards = [];
    try { shards = await readdir(factsDir); } catch { return { removed }; }
    const now = Date.now();
    for (const shard of shards) {
      const shardDir = path.join(factsDir, shard);
      for (const name of await readdir(shardDir).catch(() => [])) {
        const full = path.join(shardDir, name);
        const info = await stat(full).catch(() => null);
        if (!info) continue;
        if ((name.endsWith('.tmp') && now - info.mtimeMs > maxTempAgeMs) || now - info.mtimeMs > maxAgeMs) { await rm(full, { force: true }); removed++; }
      }
    }
    return { removed };
  }
}
