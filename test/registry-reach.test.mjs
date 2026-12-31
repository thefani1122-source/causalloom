import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/api.mjs';

// Functions reached only through a variable that holds them — a registry of
// lazy loaders, a map of handlers — are reached when the variable is read.
// Lampcode, 2026-12-31: `REGISTRY.get(name)` in loadToolHandler, tested, while
// every handler behind it traced as "No test reaches".
const FILES = {
  'src/h.ts': 'export async function handler(x: string) { return x; }\nexport async function orphan() { return 1; }\n',
  'src/handlers.ts': "export const handlers = {\n  a: (x: string) => x,\n};\n",
  'src/registry.ts': 'export const REGISTRY = new Map([\n  ["a", async () => (await import("./h.js")).handler],\n  ["b", async () => (await import("./handlers.js")).handlers.a],\n]);\nexport const NAMES = ["a", "b"];\nexport async function load(n: string) { const f = REGISTRY.get(n); return f ? await f() : undefined; }\n',
  'test/r.test.ts': "import { load } from '../src/registry';\nload('a');\n",
};

let root; let engine;
test.before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'cl-registry-'));
  for (const [file, text] of Object.entries(FILES)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), text); }
  engine = createEngine(root, { cacheDir: false });
});
test.after(async () => { await engine?.close(); await rm(root, { recursive: true, force: true }); });

test('a handler behind a registry the test reads is reached, through the registry', async () => {
  const t = await engine.trace('handler');
  assert.match(t.text, /Reached by a test: test\/r\.test\.ts \([^)]*REGISTRY[^)]*handler\)/, t.text);
  assert.doesNotMatch(t.text, /No test reaches: handler/, t.text);
});

test('and a member of an object of handlers named there is reached too', async () => {
  const t = await engine.trace('src/handlers.ts:handlers.a');
  assert.match(t.text, /Reached by a test/, t.text);
});

test('a function nothing holds is still not reached', async () => {
  const t = await engine.trace('orphan');
  assert.match(t.text, /No test reaches: orphan/, t.text);
});

test('reading a variable that holds no functions records nothing', async () => {
  const e = await engine.explain('NAMES');
  assert.doesNotMatch(e.text, /Passed as a value/, e.text);
});
