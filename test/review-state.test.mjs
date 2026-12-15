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
