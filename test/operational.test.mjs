/**
 * Operational guarantees:
 * - read-only: a full review (every tool, every concern, both analysis paths) leaves the
 *   repository exactly as it was: no tracked or untracked file touched or added, no branch,
 *   ref, worktree or stash change;
 * - concurrent indexing of several repositories, and of one repository by several processes,
 *   sharing one cache, gives the same index and leaves no corrupt or half-written entries;
 * - a cancelled indexing run leaves the engine usable.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/engine.mjs';
import { IntelTools, validateIntelArgs } from '../src/mcp/intel-tools.mjs';
import { CONCERNS } from '../src/investigate/concerns.mjs';
import { git, repoWithChange, write } from './fixtures/change-repo.mjs';

const call = (tools, name, args) => tools.call(name, validateIntelArgs(name, args));

/** Everything observable about a repository except Git's own index/stat caches. */
function fingerprint(root) {
  const files = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const info = statSync(full);
        files.push([path.relative(root, full), info.size, info.mtimeMs, info.mode, createHash('sha256').update(readFileSync(full)).digest('hex')]);
      }
    }
  };
  walk(root);
  return {
    files: files.sort((a, b) => a[0].localeCompare(b[0])),
    status: git(root, ['status', '--porcelain', '--ignored', '--untracked-files=all']),
    head: git(root, ['rev-parse', 'HEAD']),
    branch: git(root, ['symbolic-ref', 'HEAD']),
    refs: git(root, ['for-each-ref', '--format=%(refname) %(objectname)']),
    worktrees: git(root, ['worktree', 'list', '--porcelain']),
    stash: git(root, ['stash', 'list']),
    config: readFileSync(path.join(root, '.git', 'config'), 'utf8')
  };
}

test('a full review through every tool and concern does not modify the repository', async () => {
  const root = await repoWithChange();
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'causalloom-ro-cache-'));
  try {
    // An uncommitted edit and an ignored build directory must survive untouched too.
    await write(root, { '.gitignore': 'dist/\n', 'dist/out.js': 'built\n', 'src/orders.ts': readFileSync(path.join(root, 'src/orders.ts'), 'utf8') + '// local edit\n' });
    const before = fingerprint(root);

    const engine = new Engine(root, { cacheDir, semantic: { languages: [] } });
    const tools = new IntelTools(engine);
    await call(tools, 'repository_overview', {});
    for (const head of [undefined, 'HEAD']) {
      const analysis = await call(tools, 'analyze_change', { base: 'main', ...(head ? { head } : {}) });
      const changeSetId = analysis.changeSetId;
      await call(tools, 'list_changes', { changeSetId, view: 'files' });
      for (const unit of analysis.units) {
        for (const depth of ['symbol', 'direct', 'impact', 'investigation', 'architecture']) await call(tools, 'get_context', { changeSetId, unit: unit.id, depth, budgetChars: 8000 });
        await call(tools, 'change_impact', { changeSetId, unit: unit.id });
        // A unit of manifests or docs has no symbols to investigate; that answer is an error by design.
        for (const concern of CONCERNS) await call(tools, 'investigate', { changeSetId, concern, unit: unit.id }).catch(error => assert.match(error.message, /Give symbolIds or a unit/));
      }
      const symbols = await call(tools, 'find_symbols', { changeSetId, query: 'charge' });
      for (const relation of ['callers', 'callees', 'references', 'importers', 'transitive_callers']) await call(tools, 'symbol_relations', { changeSetId, symbolId: symbols.items[0].id, relation });
      await call(tools, 'read_source', { changeSetId, path: 'src/billing.ts', startLine: 1, endLine: 5 });
      await call(tools, 'record_hypothesis', { changeSetId, title: 'checkout passes one argument', status: 'candidate' });
      await call(tools, 'review_coverage', { changeSetId });
    }
    await engine.close();
    // The older path-based analysis, through the CLI.
    execFileSync(process.execPath, [fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), 'review', root, 'review my change', '--json'], { env: { ...process.env, CAUSALLOOM_CACHE_DIR: cacheDir }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });

    assert.deepEqual(fingerprint(root), before);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  }
});

const functionCount = index => [...index.symbols.values()].filter(symbol => symbol.kind === 'function').length;

async function smallRepo(name, count) {
  const root = await mkdtemp(path.join(tmpdir(), `causalloom-conc-${name}-`));
  const files = {};
  for (let i = 0; i < count; i++) files[`src/m${i}.ts`] = `import { f${(i + 1) % count} } from './m${(i + 1) % count}';\nexport function f${i}(x: number): number { return x > ${i} ? x : f${(i + 1) % count}(x + 1); }\n`;
  await write(root, files);
  git(root, ['init', '-qb', 'main']);
  return root;
}

function walkFiles(dir) {
  const out = [];
  const go = current => { for (const entry of readdirSync(current, { withFileTypes: true })) entry.isDirectory() ? go(path.join(current, entry.name)) : out.push(path.join(current, entry.name)); };
  try { go(dir); } catch { /* absent */ }
  return out;
}

test('concurrent indexing of several repositories and by several processes shares one cache safely', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'causalloom-conc-cache-'));
  const roots = await Promise.all(['a', 'b', 'c'].map((name, i) => smallRepo(name, 40 + i * 10)));
  try {
    // In one process: three engines indexing at once, each refreshed concurrently by two callers.
    const engines = roots.map(root => new Engine(root, { cacheDir, semantic: { languages: [] } }));
    const indexes = await Promise.all(engines.flatMap(engine => [engine.refresh(), engine.refresh()]));
    for (let i = 0; i < roots.length; i++) {
      assert.equal(indexes[2 * i], indexes[2 * i + 1], 'concurrent callers share one refresh');
      assert.equal(functionCount(indexes[2 * i]), 40 + i * 10);
    }
    // Several processes index the same repository with the same cache at the same time.
    const script = `
      const { Engine } = await import(${JSON.stringify(new URL('../src/engine.mjs', import.meta.url).href)});
      const engine = new Engine(process.argv[1], { cacheDir: process.argv[2], semantic: { languages: [] } });
      const index = await engine.refresh();
      process.stdout.write(JSON.stringify({ snapshot: index.snapshot.id, functions: [...index.symbols.values()].filter(symbol => symbol.kind === 'function').length, calls: index.summary().calls, cache: engine.cache.stats }));`;
    const runs = await Promise.all([0, 1, 2, 3].map(() => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, roots[2], cacheDir], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; });
      child.on('exit', code => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`indexer exited ${code}`)));
    })));
    for (const run of runs) {
      assert.equal(run.snapshot, indexes[4].snapshot.id);
      assert.equal(run.functions, 60);
      assert.deepEqual(run.calls, runs[0].calls);
      assert.equal(run.cache.corrupt, 0);
    }
    const leftovers = walkFiles(cacheDir).filter(file => file.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'no half-written cache entries');
    // Every cache entry that was written is readable by a fresh engine.
    const fresh = new Engine(roots[2], { cacheDir, semantic: { languages: [] } });
    await fresh.refresh();
    assert.equal(fresh.cache.stats.corrupt, 0);
    assert.ok(fresh.cache.stats.hits > 0);
  } finally {
    await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })));
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('a cancelled indexing run leaves the engine usable', async () => {
  const root = await smallRepo('cancel', 80);
  try {
    const engine = new Engine(root, { cacheDir: false, semantic: { languages: [] } });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(engine.refresh({ signal: controller.signal }), error => /cancel/i.test(error.name + error.message));
    assert.equal(engine.index ?? null, null, 'no partial index was installed');
    const index = await engine.refresh();
    assert.equal(functionCount(index), 80);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cache retention removes old entries and abandoned temporary files, never a write in progress', async () => {
  const { FactsCache } = await import('../src/intel/cache.mjs');
  const { mkdirSync, writeFileSync, utimesSync, existsSync } = await import('node:fs');
  const cacheRoot = await mkdtemp(path.join(tmpdir(), 'causalloom-retention-'));
  try {
    const cache = new FactsCache({ root: cacheRoot, repository: '/repo' });
    const key = cache.key('ts', '1', 'a.ts', 'f');
    await cache.put(key, { a: 1 });
    const shard = path.join(cache.dir, 'facts', key.slice(0, 2));
    const old = Date.now() / 1000 - 40 * 24 * 3600;
    mkdirSync(shard, { recursive: true });
    writeFileSync(path.join(shard, 'old.json.gz'), 'x'); utimesSync(path.join(shard, 'old.json.gz'), old, old);
    writeFileSync(path.join(shard, 'abandoned.tmp'), 'x'); utimesSync(path.join(shard, 'abandoned.tmp'), Date.now() / 1000 - 7200, Date.now() / 1000 - 7200);
    writeFileSync(path.join(shard, 'in-progress.tmp'), 'x');
    const { removed } = await cache.prune();
    assert.equal(removed, 2);
    assert.equal(existsSync(path.join(shard, 'in-progress.tmp')), true);
    assert.deepEqual(await cache.get(key), { a: 1 });
    if (process.platform !== 'win32') assert.equal(statSync(path.join(cache.dir, 'facts')).mode & 0o777, 0o700);
  } finally { await rm(cacheRoot, { recursive: true, force: true }); }
});
