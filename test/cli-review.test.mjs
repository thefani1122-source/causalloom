import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(rootDir, 'src/cli.mjs');
const runGit = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function fixtureRepo() {
  const root = await mkdtemp(path.join(tmpdir(), 'causalloom-review-'));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/legacy.ts'), 'export async function legacy(req, db) { const value = req.body; await db.users.insert(value); }\n');
  runGit(root, ['init', '-b', 'main']);
  runGit(root, ['config', 'user.email', 'test@example.invalid']);
  runGit(root, ['config', 'user.name', 'CausalLoom test']);
  runGit(root, ['add', '.']);
  runGit(root, ['commit', '-m', 'baseline']);
  await writeFile(path.join(root, 'src/new-route.ts'), 'export async function create(req, db) { const value = req.body; await db.users.insert(value); }\n');
  runGit(root, ['add', 'src/new-route.ts']);
  return root;
}

function runReview(root, args = []) {
  const result = spawnSync(process.execPath, [cliPath, 'review', root, ...args, '--json'], {
    encoding: 'utf8', cwd: rootDir, timeout: 30_000, maxBuffer: 8 * 1024 * 1024
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test('CLI defaults vague review to diff, excludes pre-existing findings and never edits the worktree', async () => {
  const root = await fixtureRepo();
  try {
    const before = runGit(root, ['status', '--porcelain']);
    const report = runReview(root, ['review my code']);
    const after = runGit(root, ['status', '--porcelain']);
    assert.equal(report.intent.scope, 'diff');
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0].sink.file, 'src/new-route.ts');
    assert.notEqual(report.findings[0].scopeStatus, 'pre-existing-or-unrelated');
    assert.equal(report.excludedFindings, 1);
    assert.equal(before, after, 'review must not modify tracked or staged changes');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('CLI whole-repository audit reports both application findings and separates test fixtures', async () => {
  const root = await fixtureRepo();
  try {
    await mkdir(path.join(root, 'test/fixtures'), { recursive: true });
    await writeFile(path.join(root, 'test/fixtures/vulnerable.ts'), 'export async function fixture(req, db) { const value = req.body; await db.users.insert(value); }\n');
    const report = runReview(root, ['review the entire repository']);
    assert.equal(report.intent.scope, 'repo');
    assert.equal(report.findings.length, 3);
    assert.deepEqual(report.findingsBySurface, { application: 2, testOrFixture: 1 });
    assert.equal(report.coverage.complete, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('CLI test review does not merge fixture findings into application findings', async () => {
  const root = await fixtureRepo();
  try {
    await mkdir(path.join(root, 'test/fixtures'), { recursive: true });
    await writeFile(path.join(root, 'test/fixtures/vulnerable.ts'), 'export async function fixture(req, db) { const value = req.body; await db.users.insert(value); }\n');
    const report = runReview(root, ['review integration tests']);
    assert.equal(report.intent.scope, 'tests');
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0].surface, 'test-or-fixture');
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('CLI path review includes a cross-file finding when the selected module is an intermediate call path', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'causalloom-path-'));
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src/route.ts'), `import { persist } from './service';\nexport async function route(req, db) { return persist(req.body, db); }\n`);
    await writeFile(path.join(root, 'src/service.ts'), `export async function persist(input, db) { await db.orders.insert(input); }\n`);
    runGit(root, ['init', '-b', 'main']);
    runGit(root, ['config', 'user.email', 'test@example.invalid']);
    runGit(root, ['config', 'user.name', 'CausalLoom test']);
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-m', 'baseline']);
    const report = runReview(root, ['review src/route.ts and connected callers', '--scope', 'path', '--path', 'src/route.ts']);
    assert.equal(report.intent.scope, 'path');
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0].sink.file, 'src/service.ts');
    assert.ok(report.findings[0].path.some(step => step.evidence?.file === 'src/route.ts'));
  } finally { await rm(root, { recursive: true, force: true }); }
});
