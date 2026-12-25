import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const json = async file => JSON.parse(await readFile(path.join(ROOT, file), 'utf8'));

test('manifests agree with each other and with the package', async () => {
  const [plugin, marketplace, pkg] = [await json('plugin/.claude-plugin/plugin.json'), await json('.claude-plugin/marketplace.json'), await json('package.json')];
  assert.equal(plugin.version, pkg.version);
  assert.deepEqual(marketplace.plugins.map(item => [item.name, item.source]), [[plugin.name, './plugin']]);
});

// The plugin folder is copied away from the repository: no package.json and no node_modules around it.
test('the plugin folder alone runs, for all three languages, as its manifest starts it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'causalloom-plugin-'));
  const plugin = path.join(dir, 'installed');
  const project = path.join(dir, 'project');
  await cp(path.join(ROOT, 'plugin'), plugin, { recursive: true });
  for (const [file, content] of Object.entries({
    'a.ts': 'export function target() {}\nexport function fromTs() { [1].map(() => target()); }\n',
    'b.py': 'class Box:\n    def open(self): ...\n\ndef from_py(box: Box):\n    box.open()\n',
    'src/lib.rs': 'pub struct Jar;\nimpl Jar { pub fn lift(&self) {} }\nfn from_rs(jar: &Jar) { jar.lift(); }\n'
  })) { await mkdir(path.dirname(path.join(project, file)), { recursive: true }); await writeFile(path.join(project, file), content); }
  const { command, args } = (await json('plugin/.claude-plugin/plugin.json')).mcpServers.causalloom;
  const fill = value => value.replace('${CLAUDE_PLUGIN_ROOT}', plugin).replace('${CLAUDE_PROJECT_DIR}', project);
  const { NODE_PATH, ...env } = process.env;
  const child = spawn(command === 'node' ? process.execPath : command, args.map(fill), { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], env: { ...env, CAUSALLOOM_CACHE_DIR: path.join(dir, 'cache') } });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', line => { const message = JSON.parse(line); waiting.get(message.id)?.resolve(message); });
  child.once('exit', code => { for (const { reject } of waiting.values()) reject(new Error(`server exited with ${code}: ${stderr.slice(0, 600)}`)); });
  let id = 0;
  const request = (method, params) => new Promise((resolve, reject) => { waiting.set(++id, { resolve, reject }); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  try {
    const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.result.serverInfo.version, (await json('package.json')).version);
    for (const [symbol, caller] of [['target', /fromTs :2/], ['Box.open', /from_py :5/], ['Jar.lift', /from_rs :3/]]) {
      const { result } = await request('tools/call', { name: 'trace', arguments: { symbol } });
      assert.match(result.content[0].text, caller);
    }
  } finally { child.removeAllListeners('exit'); const done = new Promise(resolve => child.once('exit', resolve)); child.stdin.end(); if (child.exitCode === null) await done; await rm(dir, { recursive: true, force: true }); }
});
