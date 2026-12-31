/** Impact, parameter preview, unused code, project scope and the in-process API. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/index.mjs';
import { notIndexed } from '../src/intel/blind-spots.mjs';
import { takeSnapshot } from '../src/snapshot.mjs';

async function project(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causalloom-edit-'));
  const code = createEngine(root, { cacheDir: false });
  t.after(async () => { await code.close(); await rm(root, { recursive: true, force: true }); });
  for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), text); }
  return { root, code };
}

test('impact names what no test reaches, and the routes and commands above a function', async t => {
  const { code } = await project(t, {
    'package.json': '{"name":"x","bin":{"x":"./dist/cli.js"}}',
    'src/save.ts': 'export function save(id: string) { return id; }\n',
    'src/orders.ts': "import { save } from './save';\nexport function placeOrder(id: string) { return save(id); }\nexport function archive(id: string) { return save(id); }\n",
    'src/server.ts': "import { Hono } from 'hono';\nimport { placeOrder } from './orders';\nexport const app = new Hono();\napp.post('/orders', c => c.json(placeOrder('1')));\napp.get('/health', c => c.text('ok'));\n",
    'src/cli.ts': "import { archive } from './orders';\narchive(process.argv[2]);\n",
    'test/orders.test.ts': "import { placeOrder } from '../src/orders';\nplaceOrder('1');\n"
  });
  const { text, data } = await code.impact('save');
  assert.deepEqual(data.callers.map(item => item.name).sort().filter(name => /^[a-zA-Z]+$/.test(name)), ['archive', 'placeOrder']);
  assert.deepEqual(data.untested.map(item => item.name), ['archive']);
  assert.ok(data.serves.some(item => item.startsWith('POST /orders')), text);
  assert.ok(data.serves.some(item => item.startsWith('src/cli.ts (bin')), text);
  assert.ok(!data.serves.some(item => item.includes('/health')), text);
});

test('a function handed over as a value keeps the chain, marked as not certain', async t => {
  const { code } = await project(t, {
    'src/a.ts': 'export function work() { return 1; }\n',
    'src/b.ts': "import { work } from './a';\nexport function pick(run?: () => number) { return run ?? work; }\n",
    'src/c.ts': "import { pick } from './b';\nexport function start() { return pick()(); }\n"
  });
  const { text, data } = await code.impact('work');
  assert.deepEqual(data.callers.map(item => [item.name, item.certain]), [['pick', false], ['start', false]]);
  assert.match(text, /\?pick .*as value/);
});

test('a parameter preview tells calls that pass it from calls that do not', async t => {
  const { code } = await project(t, {
    'src/f.ts': 'export function load(id: string, limit = 10, opts?: { deep: boolean }) { return id + limit + opts; }\nexport function open({ id, mode }: { id: string; mode?: string }) { return id + mode; }\n',
    'src/use.ts': "import { load, open } from './f';\nconst args: [string, number] = ['a', 1];\nload('a');\nload('b, c', 5);\nload(...args);\nopen({ id: 'x', mode: 'r' });\nopen({ id: 'y' });\nconst o = { id: 'z' };\nopen(o);\n",
    'py/g.py': 'class Box:\n    def put(self, item, tag=None):\n        return item, tag\n\ndef run():\n    b = Box()\n    b.put(1)\n    b.put(1, tag="x")\n    b.put(1, 2)\n'
  });
  const verdicts = async (symbol, name) => Object.fromEntries((await code.withoutParameter(symbol, name)).data.calls.map(call => [call.line, call.verdict]));
  assert.deepEqual(await verdicts('load', 'limit'), { 3: 'omits', 4: 'passes', 5: 'unclear' });
  assert.deepEqual(await verdicts('open', 'mode'), { 6: 'passes', 7: 'omits', 9: 'unclear' });
  assert.deepEqual(await verdicts('Box.put', 'tag'), { 7: 'omits', 8: 'passes', 9: 'passes' });
  const { text } = await code.withoutParameter('load', 'limit');
  assert.match(text, /every later argument shifts/);
  assert.match((await code.withoutParameter('load', 'nope')).text, /has no parameter "nope"/);
});

test('unused code comes in parts, and strings are never code', async t => {
  const { code } = await project(t, {
    'package.json': '{"name":"x","scripts":{"job":"node src/job.ts"},"dependencies":{"next":"15"}}',
    'app/page.tsx': "import { used } from '../src/lib';\nexport default function Page() { return used(); }\n",
    'src/lib.ts': [
      'export function used() { return helper(); }',
      'export function helper() { return 1; }',
      'export function gone() { return inner(); }',
      'function inner() { return 2; }',
      'export function byName() { return 3; }',
      'export const registered = register({ a: 1 });',
      'function register(x: object) { return x; }',
      'export function forTests() { return 4; }',
      'const fixture = "export function oldStep() { return 1; }";',
      'export function make() { return { onReady() { return fixture; } }; }',
      ''].join('\n'),
    'src/job.ts': "import { make } from './lib';\nmake();\nconsole.log('byName');\n",
    'src/orphan.ts': 'export const nobody = 1;\n',
    'src/plugins/one.ts': 'export const run = 1;\n',
    'src/loader.ts': 'export const load = (name: string) => import(`./plugins/${name}.ts`);\n',
    'src/main.py': 'def called():\n    return 1\n\ndef never():\n    return called()\n\nprint(called())\n',
    'test/lib.test.ts': "import { forTests } from '../src/lib';\nimport { load } from '../src/loader';\nforTests(); load('one');\n"
  });
  const { text, data } = await code.unused();
  const of = (part, confidence) => data[part].filter(item => !confidence || item.confidence === confidence).map(item => item.name ?? item.file);
  assert.deepEqual(of('none', 'resolved').sort(), ['gone', 'inner', 'never']);
  assert.deepEqual(of('none', 'maybe').sort(), ['byName', 'register', 'registered']);
  assert.deepEqual(data.none.find(item => item.name === 'inner').onlyUsedBy, ['gone']);
  assert.deepEqual(of('testsOnly'), ['forTests']);
  assert.deepEqual(of('ownFile'), ['helper']);
  assert.deepEqual(of('files', 'maybe'), ['src/plugins/one.ts']);
  assert.ok(of('files', 'resolved').includes('src/orphan.ts') && !of('files').includes('src/job.ts') && !of('files').includes('app/page.tsx'));
  assert.doesNotMatch(text, /oldStep|onReady/);
  assert.match(text, /only the `export` is not needed/);
});

test('include and exclude in .causalloom.json decide over folder names; a broken file is reported, not fatal', async t => {
  const { root, code } = await project(t, {
    'vendor/ours/a.ts': 'export function ours() { return 1; }\n', 'vendor/theirs/b.ts': 'export function theirs() { return 1; }\n',
    'src/a.ts': 'export function kept() { return 1; }\n', 'src/legacy/x.ts': 'export function legacy() { return 1; }\n', 'src/x.gen.ts': 'export function gen() { return 1; }\n',
    '.causalloom.json': '{"include":["vendor/ours"],"exclude":["src/legacy/","**/*.gen.ts"]}'
  });
  execFileSync('git', ['init', '-q'], { cwd: root });
  assert.deepEqual(Object.keys((await takeSnapshot(root)).contents).filter(file => file.endsWith('.ts')).sort(), ['src/a.ts', 'vendor/ours/a.ts']);
  assert.match((await code.outline()).text, /2 files excluded by \.causalloom\.json/);
  await writeFile(path.join(root, '.causalloom.json'), '{"exclude": "src"}');
  const snapshot = await takeSnapshot(root);
  assert.ok('src/legacy/x.ts' in snapshot.contents);
  assert.match(notIndexed({ snapshot }), /\.causalloom\.json is not valid .*exclude must be an array/);
});

test('the in-process API answers in text and data, and hands out its tool definitions', async t => {
  const { root, code } = await project(t, { 'src/a.ts': 'export function a() { return 1; }\nexport function b() { return a(); }\n' });
  assert.deepEqual(code.tools.map(item => item.name), ['outline', 'explain', 'trace', 'unused', 'review']);
  assert.equal((await code.trace('a')).data.callers[0].name, 'b');
  assert.equal((await code.trace('zzz')).data, null);
  await assert.rejects(code.call('trace', { symbol: 'a', nope: 1 }), /Unknown argument/);
  await writeFile(path.join(root, 'src/c.ts'), "import { a } from './a';\nexport function c() { return a(); }\n");
  assert.deepEqual((await code.call('trace', { symbol: 'a' })).data.callers.map(item => item.name).sort(), ['b', 'c']);
});
