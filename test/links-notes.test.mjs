import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/engine.mjs';
import { coChanges, linksOf, matches, parseCoverage, segments } from '../src/intel/links.mjs';
import { CompactTools } from '../src/mcp/compact-tools.mjs';
import { NoteService } from '../src/notes/server.mjs';
import { linkNotes, NoteSession, notesForEdit, notesForRead } from '../src/notes/notes.mjs';

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
async function project(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causalloom-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, files);
  return root;
}
const write = async (root, files) => { for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), text); } };
async function indexed(t, root) { const engine = new Engine(root, { cacheDir: false }); t.after(() => engine.close()); return { engine, index: await engine.refresh() }; }
const commit = (root, message = 'step') => { git(root, 'add', '-A'); git(root, 'commit', '-qm', message); };
const init = root => { git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.email', 'dev@example.com'); git(root, 'config', 'user.name', 'dev'); };

test('paths are compared by segments, with parameters and mount prefixes', () => {
  assert.deepEqual(segments('https://x.test/Orders/:id?full=1'), ['orders', '*']);
  assert.deepEqual(segments('${BASE}/api/orders/${id}/lines'), ['api', 'orders', '*', 'lines']);
  assert.ok(matches(segments('/orders/{id}/lines'), segments('/api/orders/7/lines')));
  assert.ok(!matches(segments('/orders/{id}'), segments('/orders')));
  assert.ok(!matches(segments('/status'), segments('/api/orders/status')), 'one word at the end of a longer path is no evidence');
});

const SHOP = {
  'server/main.py': 'from server.routers import orders\n\napp.include_router(orders.router, prefix="/api/orders")\n',
  'server/routers/orders.py': 'from fastapi import APIRouter\n\nrouter = APIRouter()\n\n@router.get("/{order_id}/lines")\ndef lines(order_id):\n    return db.execute("SELECT id, total FROM order_lines WHERE order_id = ?", order_id)\n\n@router.delete("/{order_id}/lines")\ndef clear(order_id):\n    bus.publish("lines-cleared", order_id)\n',
  'server/orders.py': 'def unrelated():\n    """Take the total from the order_lines of the day."""\n',
  'server/migrations/001.sql': 'CREATE TABLE order_lines (id int, total int);\n',
  'web/api.ts': 'export const lines = (id: string) => fetch(`${API}/api/orders/${id}/lines`);\n',
  'web/live.ts': 'export function listen(bus: any) { bus.on("lines-cleared", () => {}); bus.on("click", () => {}); }\n',
  '.env.example': 'API_URL=\nDB_URL=\nLOG_LEVEL=\n'
};

test('a route, its request, its table and its event are linked across languages', async t => {
  const { index } = await indexed(t, await project(t, SHOP));
  const route = linkNotes(index, 'server/routers/orders.py').join('\n');
  assert.match(route, /:5 route GET \/api\/orders\/\{order_id\}\/lines is requested at web\/api\.ts:1/);
  assert.match(route, /:7 table order_lines defined in server\/migrations\/001\.sql:1/);
  assert.match(route, /:11 "lines-cleared" is handled at web\/live\.ts:1/);
  assert.match(linkNotes(index, 'web/api.ts').join('\n'), /is served by server\/routers\/orders\.py:5 lines/);
  assert.deepEqual(linkNotes(index, 'server/orders.py'), [], 'prose that mentions a table is no query');
  assert.equal(linksOf(index), linksOf(index), 'computed once');
});

test('frameworks of other languages declare routes too', async t => {
  const { index } = await indexed(t, await project(t, {
    'A.java': '@RestController\n@RequestMapping("/pets")\npublic class A {\n  @GetMapping("/{id}")\n  public Pet one() { return null; }\n}\n',
    'B.cs': '[Route("api/[controller]")]\npublic class OrdersController {\n  [HttpPost("submit")]\n  public void Submit() {}\n}\n',
    'c.go': 'package c\n\nfunc routes(r Router) {\n\tr.Post("/carts/{id}", pay)\n}\n',
    'f.go': 'package f\n\nfunc routes(r Router) {\n\tr.Group("/api", func(api Router) {\n\t\tapi.Group("/teams", func(teams Router) {\n\t\t\tteams.Get("/:id", one)\n\t\t})\n\t})\n\tv1 := r.Group("/v1")\n\tv1.POST("/runs", run)\n}\n',
    'G.java': '@RequestMapping("/old")\nclass G {\n  @RequestMapping(value = "/save", method = RequestMethod.POST)\n  void save() {}\n}\n',
    'd.php': "<?php\nRoute::put('/users/{id}/roles', [Roles::class, 'set']);\n",
    'e.ts': "@Controller('cats')\nexport class Cats {\n  @Get(':id/owner')\n  owner() {}\n}\n",
    'app/api/items/[id]/route.ts': 'export async function PATCH() {}\n'
  }));
  assert.deepEqual(linksOf(index).routes.def.map(end => `${end.method} ${end.key}`).sort(), ['GET /api/teams/*', 'GET /cats/*/owner', 'GET /pets/*', 'PATCH /api/items/*', 'POST /api/orders/submit', 'POST /carts/*', 'POST /old/save', 'POST /v1/runs', 'PUT /users/*/roles']);
});

test('history names files that change together, and ignores sweeping commits', async t => {
  const root = await project(t, {});
  init(root);
  for (let i = 0; i < 5; i++) { await write(root, { 'a.ts': `export const a = ${i};\n`, 'b.ts': `export const b = ${i};\n`, ...(i === 0 ? { 'c.ts': 'export const c = 1;\n' } : {}) }); commit(root); }
  assert.deepEqual((await coChanges(root)).partners('a.ts'), [{ file: 'b.ts', together: 5, of: 5 }]);
  assert.deepEqual((await coChanges(root)).partners('c.ts'), []);
});

test('coverage reports are read in three formats', () => {
  assert.deepEqual(parseCoverage('SF:/r/src/a.ts\nDA:1,3\nDA:2,0\nend_of_record\n', { root: '/r' }).missed('src/a.ts'), [2]);
  assert.deepEqual(parseCoverage('mode: set\nexample.com/m/a.go:3.10,5.2 2 0\n').missed('a.go'), [3, 4, 5]);
  assert.deepEqual(parseCoverage('<coverage><class filename="a.py"><line number="4" hits="0"/><line number="5" hits="1"/></class></coverage>').missed('a.py'), [4]);
  assert.equal(parseCoverage('SF:a.ts\nDA:1,1\n').missed('other.ts'), null);
});

test('review reports what a change disconnects', async t => {
  const root = await project(t, SHOP);
  init(root); commit(root);
  await write(root, {
    'server/routers/orders.py': SHOP['server/routers/orders.py'].replace('@router.get("/{order_id}/lines")', '@router.get("/{order_id}/items")').replace('    bus.publish("lines-cleared", order_id)', '    limit = os.environ["LINE_LIMIT"]'),
    'server/migrations/002.sql': 'ALTER TABLE order_lines DROP COLUMN total;\n'
  });
  const { engine } = await indexed(t, root);
  const text = await new CompactTools(engine).call('review', { base: 'HEAD' });
  assert.match(text, /CHECK route GET \/api\/orders\/\{order_id\}\/lines is gone, still requested at web\/api\.ts:1/);
  assert.doesNotMatch(text, /route DELETE .* is gone/);
  assert.match(text, /CHECK "lines-cleared" is no longer sent anywhere, still expected at web\/live\.ts:1/);
  assert.match(text, /CHECK server\/migrations\/002\.sql:1 removes or renames column order_lines\.total, still named at server\/routers\/orders\.py:7/);
  assert.match(text, /CHECK server\/routers\/orders\.py:\d+ reads LINE_LIMIT, which \.env\.example does not list/);
});

const TWINS = {
  'app.py': 'class Router:\n    def add_api_route(self, path):\n        self.routes.append(Route(path, provider=self.provider))\n\n    def add_api_websocket_route(self, path):\n        self.routes.append(Socket(path))\n',
  'use.py': 'from app import Router\n\ndef start():\n    r = Router()\n    r.add_api_websocket_route("/x")\n'
};

test('notes say what the opened file does not show, once, and otherwise nothing', async t => {
  const { index } = await indexed(t, await project(t, { ...TWINS, 'alone.py': 'def nobody():\n    return 1\n' }));
  const session = new NoteSession();
  const read = notesForRead({ index, session, file: 'app.py' });
  assert.match(read, /used from other files: Router\.add_api_websocket_route \(use\.py:5\)/);
  assert.equal(notesForRead({ index, session, file: 'app.py' }), '');
  assert.equal(notesForRead({ index, session, file: 'alone.py' }), '');
  const edit = notesForEdit({ index, session, file: 'app.py', lines: [6] });
  assert.match(edit, /called in 1 place you have not opened: use\.py:5 `r\.add_api_websocket_route\("\/x"\)`/);
  assert.match(edit, /add_api_route \(line 2\), the counterpart of add_api_websocket_route, uses provider of the object; add_api_websocket_route does not/);
  assert.equal(notesForEdit({ index, session, file: 'app.py', lines: [6] }), '');
  session.opened.add('use.py');
  assert.ok(edit.length < 900);
});

test('files opened before the index is ready are explained with the next answer', async t => {
  const { engine, index } = await indexed(t, await project(t, { ...TWINS, 'alone.py': 'def nobody():\n    return 1\n' }));
  const early = { root: engine.root, index: null, refresh: async () => {} };
  const service = new NoteService(early);
  const read = file => ({ tool_name: 'Read', tool_input: { file_path: file }, session_id: 's', cwd: engine.root });
  assert.equal(await service.answer(read('app.py')), '');
  early.index = index;
  assert.match(await service.answer(read('alone.py')), /used from other files: Router/);
});

test('the hook gets notes from the running server and is silent without one', async t => {
  const root = await project(t, TWINS);
  const cache = await mkdtemp(path.join(os.tmpdir(), 'causalloom-cache-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const env = { ...process.env, CAUSALLOOM_CACHE_DIR: cache, CLAUDE_PROJECT_DIR: root };
  const hook = event => new Promise(resolve => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/notes/hook.mjs', import.meta.url))], { env });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('exit', code => resolve({ code, out }));
    child.stdin.end(typeof event === 'string' ? event : JSON.stringify(event));
  });
  const read = { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: path.join(root, 'app.py') }, session_id: 's', cwd: root };
  assert.deepEqual(await hook(read), { code: 0, out: '' });
  assert.deepEqual(await hook('not json'), { code: 0, out: '' });
  const server = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), 'mcp', root], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const replies = new Promise(resolve => { let text = ''; server.stdout.on('data', chunk => { text += chunk; if (/"id":2/.test(text)) resolve(); }); });
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'outline', arguments: {} } })}\n`);
  await replies;
  const { code, out } = await hook(read);
  assert.equal(code, 0);
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /used from other files: Router\.add_api_websocket_route/);
  assert.deepEqual(await hook(read), { code: 0, out: '' }, 'told once');
  assert.deepEqual(await hook({ ...read, tool_input: { file_path: '/etc/hosts' } }), { code: 0, out: '' });
  await new Promise(resolve => { server.once('exit', resolve); server.stdin.end(); });
});
