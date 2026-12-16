/**
 * Review hypotheses and coverage survive an engine (server) restart, but only onto the
 * identical change set or snapshot; stale or unreadable state is reported, never applied.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { IntelTools, validateIntelArgs } from '../src/mcp/intel-tools.mjs';
import { WORKTREE } from '../src/change/git-revisions.mjs';
import { baseline, repoWithChange, write } from './fixtures/change-repo.mjs';

const call = (tools, name, args) => tools.call(name, validateIntelArgs(name, args));
const fresh = cacheDir => root => { const engine = new Engine(root, { cacheDir }); return { engine, tools: new IntelTools(engine) }; };

async function withRepo(fn) {
  const root = await repoWithChange();
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'causalloom-state-'));
  try { await fn(root, cacheDir, fresh(cacheDir)); } finally {
    await rm(root, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  }
}

test('hypotheses and coverage are restored onto the same committed change set after a restart', async () => {
  await withRepo(async (root, cacheDir, start) => {
    const first = start(root);
    const analysis = await call(first.tools, 'analyze_change', { base: 'main', head: 'HEAD' });
    assert.equal(analysis.reviewState.status, 'none');
    await call(first.tools, 'get_context', { changeSetId: analysis.changeSetId, unit: analysis.units[0].id, depth: 'symbol' });
    const recorded = await call(first.tools, 'record_hypothesis', { changeSetId: analysis.changeSetId, title: 'checkout passes one argument to charge', file: 'src/orders.ts', line: 3, status: 'candidate' });
    const before = await call(first.tools, 'review_coverage', { changeSetId: analysis.changeSetId });

    const second = start(root); // a new process would start exactly like this: empty memory, same cache directory
    assert.equal(second.engine.hypotheses.size, 0);
    const again = await call(second.tools, 'analyze_change', { base: 'main', head: 'HEAD' });
    assert.equal(again.reviewState.status, 'restored');
    assert.equal(again.reviewState.hypotheses, 1);
    const after = await call(second.tools, 'review_coverage', { changeSetId: again.changeSetId });
    assert.equal(after.hypotheses.items.length, 1);
    assert.equal(after.hypotheses.items[0].title, recorded.recorded.title);
    assert.equal(after.symbols.examined, before.symbols.examined, 'symbol coverage restored');
    assert.deepEqual(after.units.map(unit => unit.expanded), before.units.map(unit => unit.expanded), 'unit coverage restored under the new handle');
    // The restored hypothesis can be updated and keeps its history.
    const id = after.hypotheses.items[0].id;
    const updated = await call(second.tools, 'record_hypothesis', { id, status: 'disproven', evidence: [{ class: 'observed-source-fact', ref: 'src/orders.ts:3', note: 'charge has a default for currency' }] });
    assert.equal(updated.recorded.history.length, 1);
  });
});

test('state saved for a working tree is not restored after the working tree changes', async () => {
  await withRepo(async (root, cacheDir, start) => {
    const first = start(root);
    const analysis = await call(first.tools, 'analyze_change', { base: 'main', head: WORKTREE });
    await call(first.tools, 'record_hypothesis', { changeSetId: analysis.changeSetId, title: 'about the old working tree', status: 'candidate' });

    // Same working tree: restored.
    const same = start(root);
    assert.equal((await call(same.tools, 'analyze_change', { base: 'main', head: WORKTREE })).reviewState.status, 'restored');

    await write(root, { 'src/orders.ts': `${baseline['src/orders.ts']}export const touched = true;\n` });
    const changed = start(root);
    const after = await call(changed.tools, 'analyze_change', { base: 'main', head: WORKTREE });
    assert.equal(after.reviewState.status, 'stale');
    assert.notEqual(after.reviewState.detail.savedSnapshot, after.reviewState.detail.currentSnapshot);
    assert.equal(changed.engine.hypotheses.size, 0, 'nothing from the old snapshot was applied');
    const coverage = await call(changed.tools, 'review_coverage', { changeSetId: after.changeSetId });
    assert.equal(coverage.hypotheses.items.length, 0);
    const files = await readdir(path.dirname(after.reviewState.detail.keptAt));
    assert.ok(files.some(name => name.includes('.stale-')), 'the stale state is kept aside, not deleted');
  });
});

test('hypotheses recorded without a change set come back only onto the identical snapshot', async () => {
  await withRepo(async (root, cacheDir, start) => {
    const first = start(root);
    await call(first.tools, 'repository_overview', {});
    const recorded = await call(first.tools, 'record_hypothesis', { title: 'format rounds half-even', status: 'candidate' });
    assert.equal(recorded.recorded.changeSetId, null);
    assert.ok(recorded.recorded.snapshot);

    const same = start(root);
    await same.engine.refresh();
    assert.equal(same.engine.lastSnapshotRestore.status, 'restored');
    assert.equal([...same.engine.hypotheses.values()][0].title, 'format rounds half-even');

    await write(root, { 'src/format.ts': 'export function formatAmount(value: number): string {\n  return value.toFixed(5); // edited after the hypothesis\n}\n' });
    const changed = start(root);
    await changed.engine.refresh();
    assert.equal(changed.engine.lastSnapshotRestore.status, 'none');
    assert.equal(changed.engine.hypotheses.size, 0);
  });
});

test('an unreadable state file is reported and ignored', async () => {
  await withRepo(async (root, cacheDir, start) => {
    const first = start(root);
    const analysis = await call(first.tools, 'analyze_change', { base: 'main', head: 'HEAD' });
    await call(first.tools, 'record_hypothesis', { changeSetId: analysis.changeSetId, title: 'x', status: 'candidate' });
    const dir = first.engine.reviewState.dir;
    for (const name of await readdir(dir)) if (name.startsWith('change-set-')) await writeFile(path.join(dir, name), '{"schema": "causalloom.review-state.v1", truncated');
    const second = start(root);
    const again = await call(second.tools, 'analyze_change', { base: 'main', head: 'HEAD' });
    assert.equal(again.reviewState.status, 'unreadable');
    assert.equal(second.engine.hypotheses.size, 0);
  });
});

test('persistence is off for a memory-only engine', async () => {
  const root = await repoWithChange();
  try {
    const engine = new Engine(root, { cacheDir: false });
    const tools = new IntelTools(engine);
    const analysis = await call(tools, 'analyze_change', { base: 'main', head: 'HEAD' });
    assert.equal(analysis.reviewState.status, 'disabled');
    const recorded = await call(tools, 'record_hypothesis', { changeSetId: analysis.changeSetId, title: 'y', status: 'candidate' });
    assert.match(recorded.note, /memory only/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// --- Concurrent writers, permissions, interrupted writes ---------------------------------------
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync, utimesSync, existsSync } from 'node:fs';
import { ReviewStateStore, LOCK_STALE_MS } from '../src/review-state.mjs';

const identity = { kind: 'change-set', base: 'b'.repeat(40), head: 'c'.repeat(40), headSnapshot: 'snap-1' };
const hypothesis = (uid, updated, status = 'candidate') => ({ id: 'h1', uid, title: `t-${uid}`, status, created: '2026-01-01T00:00:00.000Z', updated, evidence: [], history: [] });
function stateFile(dir) {
  const names = readdirSync(dir).filter(name => /^change-set-[0-9a-f]+\.json$/.test(name));
  assert.equal(names.length, 1, `one state file, found ${names.join(', ')}`);
  return JSON.parse(readFileSync(path.join(dir, names[0]), 'utf8'));
}

test('two writers of the same change set merge instead of overwriting; the newer record of a hypothesis wins', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'causalloom-merge-'));
  try {
    const a = new ReviewStateStore({ dir, repository: '/repo' });
    const b = new ReviewStateStore({ dir, repository: '/repo' });
    // Both processes call their first hypothesis h1; uids keep them apart.
    assert.ok(a.save(identity, { hypotheses: [hypothesis('aaa', '2026-01-01T00:00:01.000Z')], coverage: [{ kind: 'unit', id: 'u1', count: 1, last: '2026-01-01T00:00:01.000Z' }], handle: 'c1' }));
    assert.ok(b.save(identity, { hypotheses: [hypothesis('bbb', '2026-01-01T00:00:02.000Z')], coverage: [{ kind: 'unit', id: 'u2', count: 1, last: '2026-01-01T00:00:02.000Z' }], handle: 'c1' }));
    // a updates its own hypothesis later; b's older copy of nothing changes it.
    assert.ok(a.save(identity, { hypotheses: [hypothesis('aaa', '2026-01-01T00:00:03.000Z', 'disproven')], coverage: [], handle: 'c1' }));
    const saved = stateFile(dir);
    assert.deepEqual(saved.hypotheses.map(item => [item.uid, item.status]).sort(), [['aaa', 'disproven'], ['bbb', 'candidate']]);
    assert.deepEqual(saved.coverage.map(entry => entry.id).sort(), ['u1', 'u2']);
    // An older copy written afterwards does not undo the newer status.
    assert.ok(b.save(identity, { hypotheses: [hypothesis('aaa', '2026-01-01T00:00:01.000Z')], coverage: [], handle: 'c1' }));
    assert.equal(stateFile(dir).hypotheses.find(item => item.uid === 'aaa').status, 'disproven');
    assert.equal(a.stats.merged + b.stats.merged, 3);
    // Restrictive permissions on the directory and the file.
    if (process.platform !== 'win32') {
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      const file = readdirSync(dir).find(name => name.endsWith('.json'));
      assert.equal(statSync(path.join(dir, file)).mode & 0o777, 0o600);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('state of another head snapshot is moved aside, never merged into the current one', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'causalloom-merge-'));
  try {
    const store = new ReviewStateStore({ dir, repository: '/repo' });
    store.save({ ...identity, headSnapshot: 'snap-old' }, { hypotheses: [hypothesis('old', '2026-01-01T00:00:01.000Z')], coverage: [], handle: 'c1' });
    store.save(identity, { hypotheses: [hypothesis('new', '2026-01-01T00:00:02.000Z')], coverage: [], handle: 'c1' });
    assert.deepEqual(stateFile(dir).hypotheses.map(item => item.uid), ['new']);
    assert.ok(readdirSync(dir).some(name => name.includes('.stale-snap-old')));
    assert.equal(store.load(identity).state.hypotheses.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a dead writer\'s lock and temporary file do not block or corrupt later saves', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'causalloom-merge-'));
  try {
    const store = new ReviewStateStore({ dir, repository: '/repo' });
    store.save(identity, { hypotheses: [hypothesis('one', '2026-01-01T00:00:01.000Z')], coverage: [], handle: 'c1' });
    const file = path.join(dir, readdirSync(dir).find(name => name.endsWith('.json')));
    // A crashed writer left its lock and a half-written temporary file.
    writeFileSync(`${file}.lock`, '99999 0');
    const old = (Date.now() - LOCK_STALE_MS - 5000) / 1000;
    utimesSync(`${file}.lock`, old, old);
    writeFileSync(`${file}.12345.deadbeef.tmp`, '{"schema":');
    utimesSync(`${file}.12345.deadbeef.tmp`, old - 7200, old - 7200);
    const later = new ReviewStateStore({ dir, repository: '/repo' });
    assert.ok(later.save(identity, { hypotheses: [hypothesis('two', '2026-01-01T00:00:02.000Z')], coverage: [], handle: 'c1' }));
    assert.deepEqual(stateFile(dir).hypotheses.map(item => item.uid).sort(), ['one', 'two']);
    assert.equal(existsSync(`${file}.lock`), false);
    assert.equal(existsSync(`${file}.12345.deadbeef.tmp`), false, 'old temporary file pruned');
    // A truncated state file (interrupted before rename is impossible, but a disk error is not) is reported, then replaced.
    writeFileSync(file, '{"schema":"causalloom.review');
    assert.equal(later.load(identity).status, 'unreadable');
    assert.ok(later.save(identity, { hypotheses: [hypothesis('three', '2026-01-01T00:00:03.000Z')], coverage: [], handle: 'c1' }));
    assert.deepEqual(later.load(identity).state.hypotheses.map(item => item.uid), ['three']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('concurrent processes saving the same change set lose no hypothesis', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'causalloom-merge-'));
  const storeUrl = new URL('../src/review-state.mjs', import.meta.url).href;
  const script = `
    const { ReviewStateStore } = await import(${JSON.stringify(storeUrl)});
    const [dir, who] = process.argv.slice(1);
    const store = new ReviewStateStore({ dir, repository: '/repo' });
    const identity = ${JSON.stringify(identity)};
    const mine = [];
    for (let i = 0; i < 15; i++) {
      mine.push({ id: 'h' + (i + 1), uid: who + '-' + i, title: who, status: 'candidate', created: 'x', updated: new Date().toISOString(), evidence: [], history: [] });
      if (!store.save(identity, { hypotheses: mine, coverage: [{ kind: 'symbol', id: who + i, count: 1 }], handle: 'c1' })) process.exit(2);
    }
    process.stdout.write(JSON.stringify(store.stats));`;
  try {
    const writers = ['p1', 'p2', 'p3', 'p4'];
    const results = await Promise.all(writers.map(who => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, who], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; });
      child.on('exit', code => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`writer ${who} exited ${code}`)));
    })));
    const saved = stateFile(dir);
    assert.equal(saved.hypotheses.length, 60, 'every hypothesis from every process is on disk');
    assert.equal(saved.coverage.length, 60);
    assert.equal(results.reduce((sum, stats) => sum + stats.unmergedWrites, 0), 0, 'no writer gave up on the lock');
    assert.equal(readdirSync(dir).filter(name => name.endsWith('.tmp') || name.endsWith('.lock')).length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
