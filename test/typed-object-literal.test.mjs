import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/api.mjs';

// An object literal given an interface's type implements it, as a class that
// says `implements` does; and trace names the test that reaches a symbol
// instead of saying nothing. Both found on a real repository (Lampcode,
// 2026-12-31): its seam `const postgresBuildStore: BuildStore = { … }` read as
// "0 callers, no test reaches" while production called it through BuildStore.
const FILES = {
  'src/store.ts': 'export interface Store {\n  save(id: string): void;\n}\n',
  'src/disk.ts': "import type { Store } from './store';\nfunction log(id: string) {}\nexport const diskStore: Store = {\n  save(id) { log(id); },\n};\n",
  'src/memory.ts': "import type { Store } from './store';\nexport const memoryStore = {\n  save(id: string) {},\n} satisfies Store;\n",
  'src/plain.ts': 'export const notAStore = {\n  save(id: string) {},\n};\n',
  'src/use.ts': "import type { Store } from './store';\nexport function persist(s: Store) { s.save('1'); }\n",
  'src/app.ts': "import { persist } from './use';\nimport { diskStore } from './disk';\nexport function handle() { persist(diskStore); }\n",
  'src/lonely.ts': 'export function lonely() {}\n',
  'test/app.test.ts': "import { handle } from '../src/app';\nhandle();\n",
};

let root; let engine;
test.before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'cl-typed-literal-'));
  for (const [file, text] of Object.entries(FILES)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), text); }
  engine = createEngine(root, { cacheDir: false });
});
test.after(async () => { await engine?.close(); await rm(root, { recursive: true, force: true }); });

test('a method of `const x: Interface = { … }` is called through the interface', async () => {
  const t = await engine.trace('src/disk.ts:diskStore.save');
  assert.match(t.text, /1 caller/, t.text);
  assert.match(t.text, /persist/, t.text);
});

test('and so is a method of `{ … } satisfies Interface`', async () => {
  const t = await engine.trace('src/memory.ts:memoryStore.save');
  assert.match(t.text, /persist/, t.text);
});

test('the interface lists the literals among its implementations', async () => {
  const t = await engine.trace('src/store.ts:Store.save');
  assert.match(t.text, /Implemented or overridden by:[^\n]*diskStore\.save/, t.text);
  assert.match(t.text, /memoryStore\.save/, t.text);
});

test('an untyped literal with the same method name is not an implementation', async () => {
  const t = await engine.trace('src/plain.ts:notAStore.save');
  assert.match(t.text, /0 callers/, t.text);
});

test('trace names the test that reaches a symbol, with the path', async () => {
  const t = await engine.trace('src/disk.ts:diskStore.save');
  assert.match(t.text, /Reached by a test: test\/app\.test\.ts \(\d+ levels?: [^)]*handle[^)]*diskStore\.save\)/, t.text);
  assert.doesNotMatch(t.text, /No test reaches: diskStore\.save/, t.text);
});

test('and still says so when no test reaches it, with no "reached" line', async () => {
  const t = await engine.trace('lonely');
  assert.match(t.text, /No test reaches: lonely/, t.text);
  assert.doesNotMatch(t.text, /Reached by a test/, t.text);
});
