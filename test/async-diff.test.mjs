import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { git, write } from './fixtures/change-repo.mjs';
import { materializeCase } from '../eval/llm-review/harness.mjs';
import { REVIEW_CASES } from '../eval/llm-review/cases.mjs';

async function repo(base, head) {
  const root = await mkdtemp(path.join(tmpdir(), 'causalloom-async-'));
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

const base = {
  'package.json': '{"name":"async","version":"1.0.0","type":"module"}',
  'src/jobs.js': [
    'export async function save(db, x) {',
    '  try {',
    '    return await db.put(x);',
    '  } finally {',
    '    db.release();',
    '  }',
    '}',
    'export async function plain(db, x) {',
    '  return await db.get(x);',
    '}',
    'export async function notifyAll(mailer, users) {',
    '  for (const user of users) {',
    '    await mailer.send(user);',
    '  }',
    '}',
    'export async function outer(db) {',
    '  const inner = async () => { try { return await db.load(); } catch { return null; } };',
    '  return inner();',
    '}',
    'export async function audit(log, entry) {',
    '  await log.write(entry);',
    '  return true;',
    '}',
    'export function total(items) { return items.length; }',
    ''
  ].join('\n'),
  'src/use.js': "import { total } from './jobs.js';\nexport function report(items) { const n = total(items); return n + 1; }\n",
  'test/jobs.test.js': "import test from 'node:test';\nimport { report } from '../src/use.js';\ntest('report', () => { report([]); });\n"
};
const head = {
  'src/jobs.js': [
    'export async function save(db, x) {',
    '  try {',
    '    return db.put(x);',
    '  } finally {',
    '    db.release();',
    '  }',
    '}',
    'export async function plain(db, x) {',
    '  return db.get(x);',
    '}',
    'export async function notifyAll(mailer, users) {',
    '  users.forEach(async user => {',
    '    await mailer.send(user);',
    '  });',
    '}',
    'export async function outer(db) {',
    '  const inner = async () => { try { return db.load(); } catch { return null; } };',
    '  return inner();',
    '}',
    'export async function audit(log, entry) {',
    '  log.write(entry);',
    '  return true;',
    '}',
    'export async function total(items) { return items.length; }',
    ''
  ].join('\n')
};

test('async behaviour changes: finally, intentional promise return, forEach callback, floating promise, became-async', async () => {
  const root = await repo(base, head);
  try {
    const engine = new Engine(root, { cacheDir: false });
    const { changeSet } = await engine.changeSet({ base: 'main', head: 'HEAD' });
    const { results } = engine.asyncChanges(changeSet);
    const of = name => results.filter(item => item.symbol.qualifiedName === name);
    const save = of('save')[0];
    assert.equal(save.kind, 'return-await-removed-in-try');
    assert.equal(save.classification, 'behavioural-change');
    assert.equal(save.head.tryContext.kind, 'try-finally');
    assert.match(save.newBehaviour, /finally runs before the promise settles/);
    // Intentional promise return outside try: considered, not a behavioural change.
    const plain = of('plain')[0];
    assert.equal(plain.kind, 'return-await-removed');
    assert.equal(plain.classification, 'likely-equivalent');
    const notify = of('notifyAll')[0];
    assert.equal(notify.kind, 'awaited-loop-became-async-callback');
    const audit = of('audit')[0];
    assert.equal(audit.kind, 'await-removed-floating');
    const total = of('total')[0];
    assert.equal(total.kind, 'became-async');
    assert.equal(total.callers.total, 1);
    assert.equal(total.callers.usingResultWithoutAwait, 1, 'report() assigns the result without await');
    assert.equal(total.callers.items[0].fileStatus, 'unchanged');
    assert.equal(total.tests.reaching, 1);
    // Nested async function: compared on its own, with its own try/catch.
    const outer = of('outer');
    assert.equal(outer.length, 1, JSON.stringify(outer));
    assert.equal(outer[0].kind, 'return-await-removed-in-try');
    assert.equal(outer[0].nestedFunctionLine, 17);
    assert.equal(outer[0].head.tryContext.kind, 'try-catch');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the 64-file refactor: only the dropped return-await in try is reported', async () => {
  const testCase = REVIEW_CASES.find(item => item.id === 'js-large-refactor-return-without-await');
  const { root } = await materializeCase(testCase);
  try {
    const engine = new Engine(root, { cacheDir: false });
    const { changeSet } = await engine.changeSet({ base: 'main', head: 'HEAD' });
    assert.ok(changeSet.files.length >= 62);
    const { results, considered } = engine.asyncChanges(changeSet);
    assert.ok(considered.functions >= 60);
    const behavioural = results.filter(item => item.classification === 'behavioural-change');
    assert.equal(behavioural.length, 1, JSON.stringify(results.map(item => [item.symbol.qualifiedName, item.kind])));
    assert.equal(behavioural[0].symbol.file, 'services/invoice.js');
    assert.equal(behavioural[0].kind, 'return-await-removed-in-try');
    assert.equal(behavioural[0].head.tryContext.catchLine, 6);
  } finally { await rm(root, { recursive: true, force: true }); }
});
