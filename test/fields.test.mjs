import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { git, write } from './fixtures/change-repo.mjs';
import { typescriptAdapter } from '../src/languages/typescript.mjs';

async function repo(base, head) {
  const root = await mkdtemp(path.join(tmpdir(), 'causalloom-fields-'));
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

async function fieldsOf(root) {
  const engine = new Engine(root, { cacheDir: false });
  const { changeSet } = await engine.changeSet({ base: 'main', head: 'HEAD' });
  return { engine, changeSet, result: await engine.fieldChanges(changeSet) };
}

test('property references resolve per declaration: user.userId and payment.userId stay distinct', async () => {
  const files = {
    'src/types.ts': 'export interface User { userId: string }\nexport interface Payment { userId: number; amount: number }\n',
    'src/use.ts': "import { User, Payment } from './types';\nexport function f(u: User, p: Payment, k: keyof User, x: any) {\n  const { userId } = u;\n  const id = p.userId;\n  const dyn = u[k];\n  const lit: User = { userId: 'a' };\n  return x.userId + userId + id + dyn + (u as User).missing;\n}\n"
  };
  const { facts } = await typescriptAdapter.indexFiles({ files, paths: Object.keys(files), hashes: new Map() });
  const refs = facts.get('src/use.ts').propertyRefs;
  const at = (line, name) => refs.find(ref => ref.line === line && ref.name === name);
  assert.deepEqual(at(3, 'userId').targets, ['src/types.ts#User.userId']);
  assert.equal(at(3, 'userId').access, 'destructure');
  assert.deepEqual(at(4, 'userId').targets, ['src/types.ts#Payment.userId']);
  const dynamic = refs.find(ref => ref.line === 5);
  assert.equal(dynamic.basis, 'computed-key');
  assert.equal(dynamic.resolution, 'unresolved');
  assert.deepEqual(at(6, 'userId').targets, ['src/types.ts#User.userId'], 'contextually typed object literal member');
  assert.equal(at(7, 'userId').basis, 'receiver-untyped', 'any receiver is name-only');
  assert.equal(at(7, 'missing').basis, 'missing-on-type');
  assert.equal(at(7, 'missing').receiverType, 'User');
});

test('renamed interface field: unchanged typed consumer, unrelated type with the same name, destructuring and an unchanged implementation', async () => {
  const base = {
    'package.json': '{"name":"fields","version":"1.0.0"}',
    'src/types.ts': 'export interface User { userId: string; name: string }\nexport interface Payment { userId: string; amount: number }\n',
    'src/profile.ts': "import { User } from './types';\nexport function label(u: User) { return `${u.name}#${u.userId}`; }\n",
    'src/report.ts': "import { User } from './types';\nexport function ids(users: User[]) { return users.map(({ userId }) => userId); }\n",
    'src/payments.ts': "import { Payment } from './types';\nexport function payer(p: Payment) { return p.userId; }\n",
    'src/admin.ts': "import { User } from './types';\nexport class Admin implements User { userId = 'root'; name = 'admin'; }\n",
    'src/loose.js': 'export function anyId(thing) { return thing.userId; }\n'
  };
  const head = {
    'src/types.ts': 'export interface User { accountId: string; name: string }\nexport interface Payment { userId: string; amount: number }\n',
    'src/profile.ts': "import { User } from './types';\nexport function label(u: User) { return `${u.name}#${u.accountId}`; }\n"
  };
  const root = await repo(base, head);
  try {
    const { result } = await fieldsOf(root);
    const field = result.fields.find(item => item.owner === 'User' && item.oldName === 'userId');
    assert.ok(field, JSON.stringify(result.fields.map(item => [item.owner, item.oldName])));
    assert.equal(field.change, 'renamed');
    assert.equal(field.newName, 'accountId');
    assert.ok(field.renameEvidence.some(text => /only field removed/.test(text)));
    assert.ok(field.renameEvidence.some(text => /changed from \.userId to \.accountId/.test(text)));
    // Base: the checker resolved the destructuring in report.ts to User.userId.
    assert.ok(field.baseReferences.resolvedToField >= 1);
    const items = field.headReferences.items;
    const report = items.find(item => item.file === 'src/report.ts');
    assert.ok(report, JSON.stringify(items));
    assert.equal(report.fileStatus, 'unchanged');
    assert.equal(report.access, 'destructure');
    assert.equal(report.match.kind, 'type-lacks-property');
    assert.equal(report.baseResolution.resolvedTo, 'src/types.ts#User.userId');
    // Payment.userId is a different declaration: excluded, with the reason.
    assert.ok(!items.some(item => item.file === 'src/payments.ts'));
    assert.ok(field.sameNameOtherDeclarations.items.some(item => item.file === 'src/payments.ts' && item.resolvesTo.includes('src/types.ts#Payment.userId')));
    // Untyped JavaScript consumer: name-only, never upgraded.
    const loose = items.find(item => item.file === 'src/loose.js');
    assert.equal(loose.match.kind, 'name-only');
    assert.equal(loose.match.evidence, 'heuristic-inference');
    // Admin implements User and still declares the old field.
    const admin = field.implementations.find(item => item.symbol === 'Admin');
    assert.ok(admin.declaresOldName);
    assert.equal(admin.declaresNewName, null);
    assert.equal(admin.fileStatus, 'unchanged');
    // The unrelated Payment field did not change.
    assert.ok(!result.fields.some(item => item.owner === 'Payment'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('removed field with computed access and a multi-file rename where every consumer was updated', async () => {
  const base = {
    'package.json': '{"name":"fields","version":"1.0.0"}',
    'src/order.ts': 'export interface Order { total: number; legacyCode: string }\nexport function make(): Order { return { total: 1, legacyCode: "x" }; }\n',
    'src/read.ts': "import { Order } from './order';\nexport function pick(o: Order, key: keyof Order) { return o[key]; }\nexport function code(o: Order) { return o.legacyCode; }\n",
    'src/cart.ts': 'export class Cart { itemCount = 0; add() { this.itemCount += 1; } }\n',
    'src/view.ts': "import { Cart } from './cart';\nexport const show = (c: Cart) => c.itemCount;\n"
  };
  const head = {
    'src/order.ts': 'export interface Order { total: number }\nexport function make(): Order { return { total: 1 }; }\n',
    'src/read.ts': "import { Order } from './order';\nexport function pick(o: Order, key: keyof Order) { return o[key]; }\nexport function code(o: Order) { return String(o.total); }\n",
    'src/cart.ts': 'export class Cart { size = 0; add() { this.size += 1; } }\n',
    'src/view.ts': "import { Cart } from './cart';\nexport const show = (c: Cart) => c.size;\n"
  };
  const root = await repo(base, head);
  try {
    const { result } = await fieldsOf(root);
    const removed = result.fields.find(item => item.oldName === 'legacyCode');
    assert.equal(removed.change, 'removed');
    assert.equal(removed.headReferences.total, 0);
    assert.ok(removed.referencesChangedInThisDiff.oldNameRemoved >= 1);
    assert.ok(removed.unknowns.some(text => /computed-key/.test(text)), JSON.stringify(removed.unknowns));
    const renamed = result.fields.find(item => item.oldName === 'itemCount');
    assert.equal(renamed.change, 'renamed');
    assert.equal(renamed.newName, 'size');
    assert.equal(renamed.headReferences.inUnchangedFiles, 0, 'every consumer was updated in the same change');
    assert.ok(renamed.referencesChangedInThisDiff.changedToNewName >= 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});
