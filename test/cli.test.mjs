import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoWithChange } from './fixtures/change-repo.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

test('engine CLI commands share the MCP tool layer and report errors without guessing', async () => {
  const root = await repoWithChange();
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'causalloom-cli-cache-'));
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, CAUSALLOOM_CACHE_DIR: cacheDir } });
  try {
    const change = run('change', root, '--base', 'main', '--head', 'HEAD', '--files');
    assert.equal(change.status, 0, change.stderr);
    const changeJson = JSON.parse(change.stdout);
    assert.equal(changeJson.schema, 'causalloom.change.v1');
    assert.ok(changeJson.files.items.some(file => file.path === 'src/billing.ts' && file.hunks >= 2));

    const impact = JSON.parse(run('impact', root, '--base', 'main', '--head', 'HEAD', '--symbol', 'charge').stdout);
    assert.equal(impact.targets[0].name, 'charge');
    assert.equal(impact.targets[0].directCallers, 3);

    const context = JSON.parse(run('context', root, '--symbol', 'charge', '--depth', 'symbol', '--budget', '3000').stdout);
    assert.equal(context.depth, 'symbol');
    assert.ok(context.budget.usedChars <= 3000 * 1.5);

    const index = JSON.parse(run('index', root).stdout);
    assert.equal(index.index.files, 7);

    const tool = JSON.parse(run('tool', root, 'list_changes', '{"status":"removed"}', '--base', 'main', '--head', 'HEAD').stdout);
    assert.deepEqual(tool.items.map(item => item.name), ['legacyFee']);

    const missing = run('investigate', root, 'idempotency', '--symbol', 'noSuchSymbol');
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /No symbol matches/);
    const needsChange = run('tool', root, 'list_changes', '{}');
    assert.equal(needsChange.status, 2);
    assert.match(needsChange.stderr, /--base/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  }
});
