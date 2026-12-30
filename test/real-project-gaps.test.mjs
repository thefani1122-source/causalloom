/** Gaps an agent reported after using CausalLoom on a real project. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { isCodeFile } from '../src/parser.mjs';
import { classifyPath, takeSnapshot } from '../src/snapshot.mjs';
import { CompactTools } from '../src/mcp/compact-tools.mjs';

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = async (root, files) => { for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), text); } };
async function project(t, files, { commit = null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causalloom-gaps-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, files);
  if (commit) { git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.email', 'dev@example.com'); git(root, 'config', 'user.name', 'dev'); git(root, 'add', '-A'); git(root, 'commit', '-qm', commit); }
  const engine = new Engine(root, { cacheDir: false });
  t.after(() => engine.close());
  const tools = new CompactTools(engine);
  return { root, engine, explain: symbol => tools.call('explain', { symbol, source: false }), call: (name, args) => tools.call(name, args) };
}

test('build folders with source in them are read; what a build wrote is not', async t => {
  const role = (file, text = 'export const a = 1;\n') => classifyPath(file, text).primary;
  assert.equal(role('src/build/run.ts'), 'source');
  assert.equal(role('server/src/build/run.ts'), 'source');
  assert.equal(role('src/main/java/org/x/target/Target.java', 'class Target {}\n'), 'source');
  assert.equal(role('build/release.js'), 'source');
  assert.equal(role('build/main.js', '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\n'), 'build-output');
  assert.equal(role('packages/a/dist/index.js'), 'build-output');
  assert.equal(role('app/.next/server.js'), 'build-output');
  assert.equal(role('src/external/client.ts'), 'source');
  assert.ok(isCodeFile('src/build/run.ts') && !isCodeFile('dist/run.js'));
  const files = { 'src/build/run.ts': 'export function run() {}\n', 'src/main.ts': "import { run } from './build/run';\nrun();\n", 'build/main.js': 'run();\n//# sourceMappingURL=main.js.map\n' };
  const plain = await project(t, files);
  assert.ok((await takeSnapshot(plain.root)).contents['src/build/run.ts'], 'also without git');
  const { explain, call } = await project(t, files, { commit: 'first' });
  assert.match(await explain('run'), /Called by \(1\)/);
  assert.match(await call('outline', { path: 'build/main.js' }), /taken for build output/);
  assert.match(await call('outline', {}), /Not in the index: 1 file of build output \(build\/\)/);
});

test('names taken out of a dynamic import lead to the export', async t => {
  const { engine } = await project(t, {
    'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","jsx":"preserve"}}',
    'jobs.ts': 'export function stop() {}\nexport default function plan() {}\n',
    'Page.tsx': 'export default function Page() { return null; }\nexport function Side() { return null; }\n',
    'use.tsx': "const Page = lazy(() => import('./Page'));\nconst Side = lazy(() => import('./Page').then(m => ({ default: m.Side })));\nexport async function a() { const { stop } = await import('./jobs'); stop(); }\nexport function b() { return import('./jobs').then(({ stop: halt }) => halt()); }\nexport async function c() { const { default: plan } = await import('./jobs'); plan(); }\nexport function d() { return <><Page /><Side /></>; }\nexport function e({ stop }) { stop(); }\n"
  });
  const index = await engine.refresh();
  const callers = (file, name) => { const symbol = [...index.symbols.values()].find(item => item.file === file && item.name === name); return [...new Set(index.incoming(symbol.id).map(site => index.symbols.get(site.from).name))].sort(); };
  assert.deepEqual(callers('jobs.ts', 'stop'), ['a', 'b']);
  assert.deepEqual(callers('jobs.ts', 'plan'), ['c']);
  assert.deepEqual(callers('Page.tsx', 'Page'), ['d']);
  assert.deepEqual(callers('Page.tsx', 'Side'), ['d']);
});

test('a file added while the server runs satisfies imports that were waiting for it', async t => {
  const { root, engine } = await project(t, { 'a.ts': "import { go } from './b';\nexport const x = () => go();\n" });
  assert.equal((await engine.refresh()).facts.get('a.ts').calls[0].resolution, 'unresolved');
  await write(root, { 'b.ts': 'export function go() {}\n' });
  assert.equal((await engine.refresh()).facts.get('a.ts').calls[0].resolution, 'resolved');
});

const APP = {
  'server/events.ts': "export const EVENTS = { DONE: 'build:done' } as const;\n",
  'server/api.ts': "import { EVENTS } from './events';\nconst { REDIS_URL } = process.env;\nexport function cancel(io: any, db: any) { io.emit(EVENTS.DONE); return db.from('builds').select('exit_code'); }\nexport function routes(app: any) { app.post('/api/builds/:id/cancel', cancel); }\n",
  'test/api.test.ts': "test('cancel', () => request(app).post('/api/builds/7/cancel'));\n",
  'web/events.ts': "export const EVENTS = { DONE: 'build:done' } as const;\n",
  'web/page.ts': "import { EVENTS } from './events';\nexport function page(socket: any) { socket.on(EVENTS.DONE, () => {}); }\n",
  'web/Card.svelte': "<script>\n  import { page } from './page';\n  page(socket);\n</script>\n",
  'db/1.sql': 'CREATE TABLE builds (id int, exit_code int, note varchar(10, 2), PRIMARY KEY (id));\n',
  '.env.example': 'REDIS_URL=\n'
};

test('explain answers for variables, columns, events and routes', async t => {
  const { explain } = await project(t, APP);
  assert.match(await explain('REDIS_URL'), /environment variable\nListed in \(1\):\n {2}\.env\.example:1.*\nRead by \(1\):\n {2}server\/api\.ts:2/);
  assert.match(await explain('builds.exit_code'), /Defined in \(1\):\n {2}db\/1\.sql:1.*\nNamed in code that uses builds \(1\):\n {2}server\/api\.ts:3/);
  assert.match(await explain('builds'), /Columns: id, exit_code, note\n/);
  assert.match(await explain('build:done'), /Sent by \(1\):\n {2}server\/api\.ts:3.*\nHandled by \(1\):\n {2}web\/page\.ts:2/);
  assert.match(await explain('POST /api/builds/:id/cancel'), /server\/api\.ts:4, routes[\s\S]*Tested by \(1\):\n {2}test\/api\.test\.ts:1/);
});

test('tests that reach a function only through its route are named, and so are callers the graph cannot hold', async t => {
  const { explain, call } = await project(t, APP);
  assert.match(await explain('cancel'), /Tests, indirectly: test\/api\.test\.ts \(through POST \/api\/builds\/:id\/cancel\)/);
  assert.match(await explain('page'), /Not in this list: imported and used by 1 Vue or Svelte component, whose calls are not followed: web\/Card\.svelte:3/);
  assert.match(await call('trace', { symbol: 'page' }), /Not in this list: .*web\/Card\.svelte:3/);
});

test('a computed import is named where it may load the file', async t => {
  const { explain } = await project(t, { 'jobs/mail.ts': 'export function run() {}\n', 'main.ts': 'export const load = (name: string) => import(`./jobs/${name}.js`);\nexport const fixed = () => import(\n  /* chunk */ "./jobs/mail");\n' });
  assert.match(await explain('run'), /jobs\/mail\.ts may also be loaded by a computed import at main\.ts:1(?!,)/);
});

test('explain says why code was last changed', async t => {
  const { root, explain } = await project(t, { 'a.ts': 'export function one() { return 1; }\n\n\nexport function two() { return 2; }\n' }, { commit: 'Add one and two' });
  await write(root, { 'a.ts': 'export function one() { return 1; }\n\n\nexport function two() { return 3; }\n' });
  git(root, 'commit', '-qam', 'Return three\n\nTwo was wrong for customers with three carts.\n\nSigned-off-by: dev');
  assert.match(await explain('two'), /Last changed by: \n {2}\S+ \S+ Return three — Two was wrong for customers with three carts\.\n {2}\S+ \S+ Add one and two$/);
  assert.doesNotMatch(await explain('one'), /Return three/);
});

test('routes of another checkout are linked only when the user names it', async t => {
  const web = await project(t, { 'src/api.ts': "export const stop = () => fetch('/api/builds/1/cancel', { method: 'POST' });\n" });
  const { root, explain, engine } = await project(t, APP);
  assert.match(await explain('POST /api/builds/:id/cancel'), /no request to it found in this repository/);
  process.env.CAUSALLOOM_WITH = path.relative(root, web.root);
  t.after(() => { delete process.env.CAUSALLOOM_WITH; });
  assert.match(await explain('POST /api/builds/:id/cancel'), /Requested by \(1\):\n {2}\.\.\/causalloom-gaps-\w+\/src\/api\.ts:1/);
  assert.equal([...engine.index.fileSymbols.keys()].some(file => file.startsWith('..')), false);
});

test('review reports a column that leaves a CREATE TABLE while code still names it', async t => {
  const { root, call } = await project(t, APP, { commit: 'first' });
  await write(root, { 'db/1.sql': APP['db/1.sql'].replace('exit_code int', 'code int') });
  assert.match(await call('review', { base: 'HEAD' }), /CHECK db\/1\.sql no longer has column builds\.exit_code, still named at server\/api\.ts:3/);
});
