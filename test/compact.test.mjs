import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/engine.mjs';
import { COMPACT_INSTRUCTIONS, COMPACT_TOOLS, CompactTools, validateCompactArgs } from '../src/mcp/compact-tools.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const FILES = {
  'package.json': '{"name":"shop","type":"module"}',
  'src/store.ts': 'export interface Store {\n  save(id: string): void;\n}\nexport class MemoryStore implements Store {\n  save(id: string) { audit(id); }\n}\nexport class DiskStore implements Store {\n  save(id: string) {}\n}\nexport function audit(id: string) {}\n',
  'src/checkout.ts': "import { Store, MemoryStore } from './store';\n\nexport class Checkout {\n  constructor(private store: Store) {}\n  pay(id: string) {\n    const later = () => { this.store.save(id); };\n    later();\n  }\n}\nexport function run() {\n  new Checkout(new MemoryStore()).pay('1');\n}\nexport function direct(s: MemoryStore) { s.save('2'); }\nexport function loose(s: any) { s.save('3'); }\n",
  'src/other.ts': 'export class Report {\n  save() {}\n}\nexport function report(r: Report) { r.save(); }\n',
  'test/checkout.test.ts': "import { run, direct } from '../src/checkout';\nimport { MemoryStore } from '../src/store';\nrun();\nexport function t() { direct(new MemoryStore()); }\n"
};

async function repository(files = FILES) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'compact-'));
  for (const [file, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); }
  return root;
}
async function withTools(run, files) {
  const root = await repository(files);
  const engine = new Engine(root, { cacheDir: false });
  try { await run((name, args) => new CompactTools(engine).call(name, validateCompactArgs(name, args)), root); }
  finally { await engine.close(); await rm(root, { recursive: true, force: true }); }
}

test('trace resolves by type, marks dispatch, folds closures and reports what stayed unresolved', () => withTools(async call => {
  const text = await call('trace', { symbol: 'MemoryStore.save', depth: 2 });
  assert.match(text, /^MemoryStore\.save \(method\) src\/store\.ts:5/);
  assert.match(text, /L1 direct :13/);
  assert.match(text, /L1 \?Checkout\.pay :6 \(in later\)/, 'the closure is reported under its method, as a possible dispatch');
  assert.match(text, /L2 \?run :11 → Checkout\.pay/);
  assert.match(text, /plus 1 in 1 test file/);
  assert.match(text, /Not resolved: 1 other call .*src\/checkout\.ts:14/);
  assert.doesNotMatch(text, /Report|report/, 'a method of the same name on another class is not a caller');
}));

test('trace callees, and the path between two symbols', () => withTools(async call => {
  const callees = await call('trace', { symbol: 'run', direction: 'callees', depth: 3 });
  assert.match(callees, /L1 Checkout\.pay :5/);
  assert.match(callees, /L2 Store\.save :2 {2}← Checkout\.pay|L2 Store\.save :2 ← Checkout\.pay/);
  assert.match(callees, /L3 \?audit :10/);
  const route = await call('trace', { symbol: 'run', to: 'audit' });
  assert.match(route, /run reaches audit in 3 calls/);
  assert.match(route, /line 6: const later = \(\) => \{ this\.store\.save\(id\); \};/);
  assert.match(await call('trace', { symbol: 'audit', to: 'run' }), /^No call path/);
}));

test('symbols are named by qualified name, file or line; ambiguity lists the choices', () => withTools(async call => {
  const ambiguous = await call('trace', { symbol: 'save' });
  assert.match(ambiguous, /"save" names 4 symbols/);
  for (const name of ['src/store.ts:MemoryStore.save', 'src/other.ts:Report.save']) {
    assert.ok(ambiguous.includes(name));
    assert.match(await call('trace', { symbol: name }), new RegExp(`^${name.split(':')[1].replace('.', '\\.')} `), 'the listed name can be passed back');
  }
  assert.match(await call('trace', { symbol: 'src/store.ts:5' }), /^MemoryStore\.save/);
  assert.match(await call('trace', { symbol: 'MemoryStore::save' }), /^MemoryStore\.save/);
  assert.match(await call('trace', { symbol: 'memorystore' }), /^MemoryStore/);
  assert.match(await call('trace', { symbol: 'MemoryStor' }), /No symbol named "MemoryStor"\. Closest:\n.*MemoryStore/);
}));

test('explain answers source, callers, callees, hierarchy and tests in one call', () => withTools(async call => {
  const text = await call('explain', { symbol: 'MemoryStore.save' });
  assert.match(text, /5 {4}save\(id: string\) \{ audit\(id\); \}/);
  assert.match(text, /Implements or overrides: Store\.save src\/store\.ts:2/);
  assert.match(text, /Called by \(2\): \n {2}direct src\/checkout\.ts:13\n {2}\?Checkout\.pay .*:6/);
  assert.match(text, /Calls \(1\): \n {2}audit src\/store\.ts:10/);
  const cls = await call('explain', { symbol: 'Store' });
  assert.match(cls, /Subtypes: MemoryStore .*DiskStore/);
}));

test('outline maps the repository, a directory and a file, and ranks a word search', () => withTools(async call => {
  assert.match(await call('outline', {}), /^5 code files|^4 code files/);
  assert.match(await call('outline', { path: 'src' }), /store\.ts: .*MemoryStore/);
  assert.match(await call('outline', { path: 'src/store.ts' }), /4 {2}export class MemoryStore implements Store.*\n {2}5 {2}method save\(id: string\)/);
  assert.match((await call('outline', { query: 'memory saving' })).split('\n')[0], /MemoryStore\.save/);
  assert.match(await call('outline', { path: 'nope' }), /Nothing indexed at "nope"/);
}));

test('changes lists what a diff did and the untouched code it affects', async () => {
  const root = await repository();
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'one');
  await writeFile(path.join(root, 'src/other.ts'), 'export class Report {\n  save(force: boolean) {}\n}\n');
  await writeFile(path.join(root, 'src/store.ts'), FILES['src/store.ts'].replace('save(id: string) { audit(id); }', 'save(id: string, sync: boolean) { audit(id); }'));
  const engine = new Engine(root, { cacheDir: false });
  try {
    const text = await new CompactTools(engine).call('changes', {});
    assert.match(text, /src\/store\.ts: .*!MemoryStore\.save/);
    assert.match(text, /src\/other\.ts: .*!Report\.save, -report/);
    assert.match(text, /!MemoryStore\.save ← .*direct src\/checkout\.ts:13/);
  } finally { await engine.close(); await rm(root, { recursive: true, force: true }); }
});

function connect(args, env = {}) {
  const child = spawn(process.execPath, [CLI, 'mcp', ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', line => { const message = JSON.parse(line); waiting.get(message.id)?.(message); });
  let id = 0;
  return {
    request: (method, params) => new Promise(resolve => { waiting.set(++id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); }),
    close: () => new Promise(resolve => { child.once('exit', resolve); child.stdin.end(); })
  };
}

test('the MCP server serves five small tools by default, as text, and negotiates old protocol versions', async () => {
  const root = await repository();
  const cache = await mkdtemp(path.join(os.tmpdir(), 'compact-cache-'));
  const server = connect(['${CLAUDE_PROJECT_DIR}'], { CLAUDE_PROJECT_DIR: root, CAUSALLOOM_CACHE_DIR: cache });
  try {
    const init = await server.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.result.protocolVersion, '2024-11-05');
    assert.ok(init.result.instructions.length < 1200);
    const { result: { tools } } = await server.request('tools/list', {});
    assert.deepEqual(tools.map(item => item.name), ['outline', 'explain', 'trace', 'unused', 'review']);
    assert.ok(JSON.stringify(tools).length < 5000, `tool definitions stay small: ${JSON.stringify(tools).length}`);
    const { result } = await server.request('tools/call', { name: 'trace', arguments: { symbol: 'MemoryStore.save' } });
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent, undefined, 'the answer is sent once');
    assert.match(result.content[0].text, /direct/);
    const wrong = await server.request('tools/call', { name: 'trace', arguments: { name: 'x' } });
    assert.equal(wrong.result.isError, true);
    assert.match(wrong.result.content[0].text, /takes: symbol/);
    const hidden = await server.request('tools/call', { name: 'find_symbols', arguments: { query: 'x' } });
    assert.match(hidden.result.content[0].text, /Unknown CausalLoom tool/);
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); await rm(cache, { recursive: true, force: true }); }
});

test('an unknown protocol version is answered with one the server speaks', async () => {
  const root = await repository();
  const server = connect([root, '--tools=all'], { CAUSALLOOM_CACHE_DIR: path.join(root, '.cache') });
  try {
    const init = await server.request('initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-11-25');
    const { result: { tools } } = await server.request('tools/list', {});
    assert.ok(tools.length > COMPACT_TOOLS.length + 15 && tools.some(item => item.name === 'investigate'));
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});

test('instructions and descriptions name only tools that exist', () => {
  const names = new Set(COMPACT_TOOLS.map(item => item.name));
  for (const name of ['trace', 'explain', 'outline', 'review']) { assert.ok(names.has(name)); assert.ok(COMPACT_INSTRUCTIONS.includes(name)); }
});
