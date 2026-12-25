import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/engine.mjs';
import { git, write } from './fixtures/change-repo.mjs';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-lsp.mjs');

const base = {
  'pkg/__init__.py': '',
  'pkg/a.py': 'def helper():\n    return 1\n\ndef other():\n    return 2\n',
  'pkg/c.py': 'class Worker:\n    def process(self):\n        return 0\n',
  'pkg/b.py': 'from pkg.a import helper\n\ndef run(x):\n    return x\n',
  'pkg/main.py': 'from pkg.b import run\n\ndef main():\n    return run(1)\n'
};
const head = { 'pkg/b.py': 'from pkg.a import helper\n\ndef run(x):\n    helper()\n    x.process()\n    return x\n' };

async function repo() {
  const root = await mkdtemp(path.join(tmpdir(), 'causalloom-semantic-'));
  await write(root, base);
  git(root, ['init', '-qb', 'main']);
  git(root, ['config', 'user.email', 'test@example.invalid']);
  git(root, ['config', 'user.name', 'CausalLoom test']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  git(root, ['checkout', '-qb', 'feature']);
  await write(root, head);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'change']);
  return root;
}

const fake = (env, extra = {}) => ({ languages: ['python'], servers: { python: { command: process.execPath, args: [FAKE], env: { FAKE_LSP: '1', ...env } } }, requestTimeoutMs: 2000, startupTimeoutMs: 10000, ...extra });

async function analyze(root, semantic, cacheDir = false) {
  const engine = new Engine(root, { cacheDir, semantic });
  try {
    const { changeSet } = await engine.changeSet({ base: 'main', head: 'HEAD' });
    const run = changeSet.symbols.find(symbol => symbol.qualifiedName === 'run');
    const report = await engine.semanticEvidence({ changeSet, symbolIds: [run.id] });
    return { report, result: report.results[0], engine };
  } finally { await engine.close(); }
}

test('semantic second opinion: conflict shown with both targets, gain, references and diagnostics on changed lines, with provenance', async () => {
  const root = await repo();
  try {
    const { result } = await analyze(root, fake({
      // helper is deliberately answered with the wrong declaration to produce a conflict.
      FAKE_LSP_DEFS: JSON.stringify({ helper: 'pkg/a.py:4:4', process: 'pkg/c.py:2:8' }),
      FAKE_LSP_REFS: JSON.stringify({ run: ['pkg/main.py:4:11', 'pkg/main.py:1:18'] }),
      FAKE_LSP_DIAG: JSON.stringify({ 'pkg/b.py': [{ line: 5, message: 'Cannot access attribute "process"', code: 'reportAttributeAccessIssue' }, { line: 1, message: 'unused import', code: 'reportUnusedImport' }] })
    }));
    assert.equal(result.unavailable, undefined, result.unavailable);
    const helper = result.calls.find(call => call.call === 'helper');
    assert.equal(helper.outcome, 'conflict');
    assert.equal(helper.ours.qualifiedName, 'helper');
    assert.equal(helper.serverAnswer.qualifiedName, 'other');
    assert.match(helper.note, /Both are shown; neither is chosen/);
    const process = result.calls.find(call => call.call === 'x.process');
    assert.equal(process.outcome, 'gain');
    assert.equal(process.serverAnswer.qualifiedName, 'Worker.process');
    assert.equal(process.serverAnswer.evidence, 'static-derived');
    assert.notEqual(process.ours.evidence, 'static-derived', 'CausalLoom\'s own edge is not upgraded');
    assert.equal(result.provenance.server, 'fake-lsp 0.0.1');
    assert.ok(result.provenance.environmentFingerprint && result.provenance.configHash);
    assert.equal(process.request, 'textDocument/definition');
    const refs = result.references[0];
    assert.equal(refs.target.qualifiedName, 'run');
    assert.equal(refs.confirmed, 1, 'main.py:4 is also a CausalLoom caller');
    assert.equal(refs.serverOnly.length, 1, 'the import on main.py:1 is a reference, not a call');
    const onChanged = result.diagnostics.filter(item => item.onChangedLine);
    assert.deepEqual(onChanged.map(item => item.line), [5]);
    assert.equal(result.diagnostics.find(item => item.line === 1).onChangedLine, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('timeouts and an absent server leave the review usable and say why', async () => {
  const root = await repo();
  try {
    const hung = await analyze(root, fake({ FAKE_LSP_MODE: 'hang' }, { requestTimeoutMs: 200 }));
    assert.ok(hung.result.calls.every(call => call.outcome === 'error'));
    assert.ok(hung.result.unknowns.some(text => /request\(s\) failed .*no answer within 200 ms/.test(text)), JSON.stringify(hung.result.unknowns));
    const absent = await analyze(root, { languages: ['python'], servers: { python: { command: 'causalloom-no-such-language-server' } } });
    assert.match(absent.result.unavailable, /not installed/);
    assert.equal(absent.report.status.servers.python.state, 'unavailable');
    const disabled = await analyze(root, { languages: [] });
    assert.match(disabled.result.unavailable, /disabled/);
    assert.equal(disabled.report.status.servers.rust.state, 'disabled');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a crashed server is restarted once; crashing again makes it unavailable', async () => {
  const root = await repo();
  const marker = path.join(root, '..', `crash-marker-${Date.now()}`);
  try {
    const once = await analyze(root, fake({ FAKE_LSP_MODE: 'crash-once', FAKE_LSP_MARKER: marker, FAKE_LSP_DEFS: JSON.stringify({ helper: 'pkg/a.py:1:4' }) }));
    assert.ok(once.result.unknowns.some(text => /restarted once/.test(text)));
    assert.equal(once.result.calls.find(call => call.call === 'helper').outcome, 'agree');
    const always = await analyze(root, fake({ FAKE_LSP_MODE: 'crash' }));
    assert.ok(always.result.unavailable || always.result.calls.every(call => call.outcome === 'error'), JSON.stringify(always.result).slice(0, 400));
  } finally { await rm(root, { recursive: true, force: true }); await rm(marker, { force: true }); }
});

test('answers are cached per environment fingerprint; a changed environment discards them', async () => {
  const root = await repo();
  const work = await mkdtemp(path.join(tmpdir(), 'causalloom-semantic-env-'));
  try {
    const site = path.join(work, 'site-packages');
    await mkdir(site, { recursive: true });
    const interpreter = path.join(work, 'python3');
    await writeFile(interpreter, `#!/bin/sh\necho '{"executable":"${interpreter}","version":"3.99.0","prefix":"${work}","purelib":"${site}","platlib":"${site}"}'\n`);
    await chmod(interpreter, 0o755);
    const options = fake({ FAKE_LSP_DEFS: JSON.stringify({ helper: 'pkg/a.py:1:4' }) }, { python: { interpreter } });
    const cacheDir = path.join(work, 'cache');
    const first = await analyze(root, options, cacheDir);
    assert.equal(first.result.cache.status, 'miss');
    assert.equal(first.result.environment.version, '3.99.0');
    const second = await analyze(root, options, cacheDir);
    assert.equal(second.result.cache.status, 'hit');
    assert.equal(second.result.limits.queries, 0, 'every answer came from the cache');
    await mkdir(path.join(site, 'requests-2.32.0.dist-info'));
    const third = await analyze(root, options, cacheDir);
    assert.equal(third.result.cache.status, 'stale-environment');
    assert.ok(third.result.limits.queries > 0);
    assert.equal(third.result.environment.distributions, 1);
  } finally { await rm(root, { recursive: true, force: true }); await rm(work, { recursive: true, force: true }); }
});

// Real servers: skipped (with the reason) where they are not installed, e.g. on the default CI job.
import { spawnSync } from 'node:child_process';
const installed = (command, args = ['--version']) => spawnSync(command, args, { encoding: 'utf8', timeout: 20000 }).status === 0;
const hasPyright = installed('pyright');
const hasRustAnalyzer = installed('rust-analyzer') && installed('cargo');
// The optional semantic-servers CI job sets this, so a missing server fails there instead of skipping.
if (process.env.CAUSALLOOM_REQUIRE_SEMANTIC_SERVERS === '1' && !(hasPyright && hasRustAnalyzer && process.env.CAUSALLOOM_TEST_OLD_RUST_ANALYZER_BIN)) {
  test('semantic servers are required in this job', () => { assert.fail(`pyright installed: ${hasPyright}; rust-analyzer and cargo installed: ${hasRustAnalyzer}; old rust-analyzer: ${process.env.CAUSALLOOM_TEST_OLD_RUST_ANALYZER_BIN ?? 'not set'}`); });
}

async function changedRepo(baseFiles, headFiles) {
  const root = await mkdtemp(path.join(tmpdir(), 'causalloom-semantic-real-'));
  await write(root, baseFiles);
  git(root, ['init', '-qb', 'main']);
  git(root, ['config', 'user.email', 'test@example.invalid']);
  git(root, ['config', 'user.name', 'CausalLoom test']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  await write(root, headFiles);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'change']);
  return root;
}

test('Pyright: an inferred-type call the syntactic resolver leaves unresolved is a gain with provenance', { skip: hasPyright ? false : 'pyright is not installed', timeout: 180000 }, async () => {
  const root = await changedRepo({
    'pkg/__init__.py': '',
    'pkg/greet.py': 'class Greeter:\n    def hello(self, name):\n        return "hi " + name\n\n\ndef make():\n    return Greeter()\n',
    'pkg/use.py': 'from pkg.greet import make\n\n\ndef run():\n    g = {"a": make()}["a"]\n    return g\n'
  }, { 'pkg/use.py': 'from pkg.greet import make\n\n\ndef run():\n    g = {"a": make()}["a"]\n    return g.hello("x")\n' });
  const engine = new Engine(root, { cacheDir: false, semantic: { languages: ['python'] } });
  try {
    const { changeSet } = await engine.changeSet({ base: 'HEAD~1', head: 'HEAD', useMergeBase: false });
    const run = changeSet.symbols.find(symbol => symbol.qualifiedName === 'run');
    const { results: [result] } = await engine.semanticEvidence({ changeSet, symbolIds: [run.id] });
    assert.equal(result.unavailable, undefined, result.unavailable);
    assert.match(result.provenance.server, /Pyright|pyright/);
    const hello = result.calls.find(call => call.call === 'g.hello');
    assert.equal(hello.outcome, 'gain');
    assert.equal(hello.serverAnswer.qualifiedName, 'Greeter.hello');
    assert.equal(result.calls.find(call => call.call === 'make').outcome, 'agree');
    assert.equal(result.counts.conflict, 0);
  } finally { await engine.close(); await rm(root, { recursive: true, force: true }); }
});

test('rust-analyzer: trait method dispatch on a concrete type, with build scripts and proc macros off', { skip: hasRustAnalyzer ? false : 'rust-analyzer or cargo is not installed', timeout: 400000 }, async () => {
  const root = await changedRepo({
    'Cargo.toml': '[package]\nname = "tr"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n',
    'src/lib.rs': 'pub trait Shape {\n    fn area(&self) -> f64;\n}\n\npub struct Square(pub f64);\n\nimpl Shape for Square {\n    fn area(&self) -> f64 {\n        self.0 * self.0\n    }\n}\n\npub fn total(s: &Square) -> f64 {\n    0.0\n}\n'
  }, { 'src/lib.rs': 'pub trait Shape {\n    fn area(&self) -> f64;\n}\n\npub struct Square(pub f64);\n\nimpl Shape for Square {\n    fn area(&self) -> f64 {\n        self.0 * self.0\n    }\n}\n\npub fn total(s: &Square) -> f64 {\n    s.area()\n}\n' });
  const engine = new Engine(root, { cacheDir: false, semantic: { languages: ['rust'] } });
  try {
    const { changeSet } = await engine.changeSet({ base: 'HEAD~1', head: 'HEAD', useMergeBase: false });
    const total = changeSet.symbols.find(symbol => symbol.qualifiedName === 'total');
    const { results: [result] } = await engine.semanticEvidence({ changeSet, symbolIds: [total.id] });
    assert.equal(result.unavailable, undefined, result.unavailable);
    assert.equal(result.provenance.buildScripts, 'disabled');
    const area = result.calls.find(call => call.call === 's.area');
    assert.ok(['gain', 'agree'].includes(area.outcome), JSON.stringify(area));
    assert.match(area.serverAnswer.qualifiedName, /area$/);
    assert.equal(result.counts.conflict, 0);
    assert.equal(git(root, ['status', '--porcelain']).trim(), '', 'the repository is unchanged (no Cargo.lock, no target/)');
  } finally { await engine.close(); await rm(root, { recursive: true, force: true }); }
});

// Read-only guard for rust-analyzer versions that let cargo metadata write Cargo.lock into the repository.
// CAUSALLOOM_TEST_OLD_RUST_ANALYZER_BIN points at such a toolchain's bin directory (1.89.0); the optional CI job sets it.
import { rustAnalyzerDate, cargoLockChanges, RUST_ANALYZER_VERIFIED_SINCE } from '../src/semantic/lsp-service.mjs';

test('rust-analyzer version dates and lockfile comparison', () => {
  assert.equal(rustAnalyzerDate('rust-analyzer 1.89.0 (2948388 2025-08-04)'), '2025-08-04');
  assert.equal(rustAnalyzerDate('rust-analyzer 0.3.2600-standalone (abc1234 2026-03-02)'), '2026-03-02');
  assert.equal(rustAnalyzerDate('rust-analyzer'), null);
  assert.ok('2025-08-04' < RUST_ANALYZER_VERIFIED_SINCE && '2025-09-14' >= RUST_ANALYZER_VERIFIED_SINCE);
  assert.deepEqual(cargoLockChanges({ 'Cargo.lock': null, 'a/Cargo.lock': 'x' }, { 'Cargo.lock': 'y', 'a/Cargo.lock': 'z' }), [{ file: 'Cargo.lock', change: 'created' }, { file: 'a/Cargo.lock', change: 'modified' }]);
});

const oldRa = process.env.CAUSALLOOM_TEST_OLD_RUST_ANALYZER_BIN;
test('an old rust-analyzer is not started; if allowed anyway, the lockfile it writes is reported, not hidden or undone', { skip: oldRa ? false : 'CAUSALLOOM_TEST_OLD_RUST_ANALYZER_BIN is not set', timeout: 400000 }, async () => {
  const root = await changedRepo({ 'Cargo.toml': '[package]\nname = "old"\nversion = "0.1.0"\nedition = "2021"\n', 'src/lib.rs': 'pub fn a() -> u8 { 1 }\n' }, { 'src/lib.rs': 'pub fn a() -> u8 { 2 }\npub fn b() -> u8 { a() }\n' });
  const servers = { rust: { command: path.join(oldRa, 'rust-analyzer'), env: { PATH: `${oldRa}${path.delimiter}${process.env.PATH}` } } };
  const run = async () => {
    const engine = new Engine(root, { cacheDir: false, semantic: { languages: ['rust'], servers } });
    try {
      const { changeSet } = await engine.changeSet({ base: 'HEAD~1', head: 'HEAD', useMergeBase: false });
      const { results: [result] } = await engine.semanticEvidence({ changeSet, symbolIds: changeSet.symbols.map(symbol => symbol.id) });
      return result;
    } finally { await engine.close(); }
  };
  try {
    const refused = await run();
    assert.match(refused.unavailable, /not started: versions released before/);
    assert.equal(git(root, ['status', '--porcelain']).trim(), '', 'nothing was run, nothing changed');
    process.env.CAUSALLOOM_RUST_ANALYZER_UNVERIFIED = '1';
    const allowed = await run();
    assert.deepEqual(allowed.repositoryChanges, [{ file: 'Cargo.lock', change: 'created' }]);
    assert.ok(allowed.environment.issues.some(issue => /did not undo it/.test(issue)));
    assert.equal(git(root, ['status', '--porcelain']).trim(), '?? Cargo.lock', 'reported, and left for the user to see');
  } finally {
    delete process.env.CAUSALLOOM_RUST_ANALYZER_UNVERIFIED;
    await rm(root, { recursive: true, force: true });
  }
});
