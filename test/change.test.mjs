import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { WORKTREE } from '../src/change/git-revisions.mjs';
import { baseline, git, repoWithChange, write } from './fixtures/change-repo.mjs';

test('change sets classify symbol changes, dependencies and API surface from real git history', async () => {
  const root = await repoWithChange();
  try {
    const engine = new Engine(root, { cacheDir: false });
    const { changeSet } = await engine.changeSet({ base: 'main', head: 'HEAD' });
    const status = name => changeSet.symbols.find(symbol => symbol.qualifiedName === name)?.status;
    assert.equal(status('charge'), 'interface-changed');
    assert.equal(status('formatAmount'), 'modified');
    assert.equal(status('refund'), 'formatting-only');
    assert.equal(status('legacyFee'), 'removed');
    assert.equal(status('upsell'), 'added');
    assert.equal(status('pad'), 'moved');
    const charge = changeSet.symbols.find(symbol => symbol.qualifiedName === 'charge');
    assert.deepEqual(charge.changes, ['signature', 'parameters', 'body']);
    assert.equal(charge.packagePublic, true, 're-exported from the package entry');
    assert.deepEqual(charge.new.params, { min: 2, max: 2, names: ['amount', 'currency'] });
    const deps = Object.fromEntries(changeSet.dependencies.map(item => [item.name, item.change]));
    assert.deepEqual(deps, { zod: 'version-changed', stripe: 'added' });
    const billing = changeSet.files.find(file => file.path === 'src/billing.ts');
    assert.ok(billing.hunks >= 2, `hunks: ${billing.hunks}`);
    assert.equal(changeSet.files.find(file => file.path === 'src/strings.ts').oldPath, 'src/util/strings.ts');
    assert.ok(changeSet.units.some(unit => unit.category === 'dependencies'));
    assert.ok(changeSet.units.every(unit => unit.files.length > 0));
    assert.equal(changeSet.comparison.base.mergeBaseUsed, true);
    assert.ok(!changeSet.files.some(file => file.path === 'docs/NOTES.md'), 'commits on main after the branch point are not part of the change');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('impact reaches unchanged callers and tests, and finds references left to removed symbols', async () => {
  const root = await repoWithChange();
  try {
    const engine = new Engine(root, { cacheDir: false });
    const { changeSet, index } = await engine.changeSet({ base: 'main', head: 'HEAD' });
    const targets = changeSet.symbols.filter(symbol => ['charge', 'legacyFee'].includes(symbol.qualifiedName));
    const impact = await engine.impact(index, changeSet, targets, { maxDepth: 3 });
    const charge = impact.targets.find(item => item.name === 'charge');
    assert.equal(charge.directCallers, 3, 'checkout, upsell and the test call charge');
    assert.ok(impact.unchangedFilesAffected.files.some(item => (item.file ?? item) === 'src/orders.ts'));
    assert.ok(impact.tests.items.some(item => item.file === 'test/billing.test.ts'));
    const dangling = impact.danglingReferences.filter(item => item.name === 'legacyFee');
    assert.ok(dangling.some(item => item.file === 'src/orders.ts' && item.kind === 'named-import-of-removed-symbol'));
    const bounded = await engine.impact(index, changeSet, targets, { maxDepth: 3, limit: 1 });
    assert.equal(bounded.targets.length, 1);
    assert.deepEqual([bounded.targetsSummary.total, bounded.targetsSummary.listed], [2, 1]);
    assert.equal(bounded.targets[0].name, 'charge', 'the target with the widest reach is listed first');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('working-tree change sets go stale when files change; committed heads do not', async () => {
  const root = await repoWithChange();
  try {
    const engine = new Engine(root, { cacheDir: false });
    await write(root, { 'src/format.ts': 'export function formatAmount(value: number): string {\n  return value.toFixed(4);\n}\n' });
    const committed = (await engine.changeSet({ base: 'main', head: 'HEAD' })).changeSet;
    const worktree = (await engine.changeSet({ base: 'main', head: WORKTREE })).changeSet;
    assert.notEqual(committed.id, worktree.id);
    await write(root, { 'src/orders.ts': `${baseline['src/orders.ts']}export const touched = true;\n` });
    await engine.refresh();
    assert.equal(engine.findChangeSet(committed.id), committed);
    assert.throws(() => engine.findChangeSet(worktree.id), /call analyze_change again/);
    const again = (await engine.changeSet({ base: 'main', head: WORKTREE })).changeSet;
    assert.notEqual(again.id, worktree.id, 'handles are never reused');
    assert.ok(again.files.some(file => file.path === 'src/orders.ts'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('revision indexes and change sets kept in memory are bounded', async () => {
  const root = await repoWithChange();
  try {
    const engine = new Engine(root, { cacheDir: false, maxRevisionIndexes: 1 });
    const head = await engine.indexAtRevision('HEAD');
    assert.equal(await engine.indexAtRevision('HEAD'), head, 'a cached revision is reused');
    await engine.indexAtRevision('main');
    assert.equal(engine.revisionIndexes.size, 1);
    assert.notEqual(await engine.indexAtRevision('HEAD'), head, 'the older revision was evicted');
    const first = (await engine.changeSet({ base: 'main', head: 'HEAD' })).changeSet;
    // Distinct cache keys: the same base spelled nine ways.
    const bases = ['main', 'main~0', 'main^0', 'main~0^0', 'main^0~0', 'main~0~0', 'main^0^0', 'main~0^0~0', 'main^0~0^0'];
    for (const base of bases) await engine.changeSet({ base, head: 'HEAD', useMergeBase: false });
    assert.ok(engine.changeSets.size <= 8);
    assert.throws(() => engine.findChangeSet(first.id), /dropped from memory/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Python changes are classified with the syntactic adapter on both sides of the diff', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'causalloom-pychange-'));
  try {
    await write(root, { 'app/service.py': 'def handle(event):\n    return event\n\ndef old_helper():\n    pass\n', 'app/__init__.py': '' });
    git(root, ['init', '-qb', 'main']);
    git(root, ['config', 'user.email', 'test@example.invalid']);
    git(root, ['config', 'user.name', 'CausalLoom test']);
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'base']);
    await write(root, { 'app/service.py': 'def handle(event, *, retry=False):\n    return event\n' });
    const engine = new Engine(root, { cacheDir: false });
    const { changeSet } = await engine.changeSet({ base: 'main' });
    const handle = changeSet.symbols.find(symbol => symbol.qualifiedName === 'handle');
    assert.equal(handle.status, 'interface-changed');
    assert.deepEqual(handle.new.params, { min: 1, max: 2, names: ['event', 'retry'] });
    assert.equal(changeSet.symbols.find(symbol => symbol.qualifiedName === 'old_helper').status, 'removed');
  } finally { await rm(root, { recursive: true, force: true }); }
});
