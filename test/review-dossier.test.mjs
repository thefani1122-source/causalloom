import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { CompactTools } from '../src/mcp/compact-tools.mjs';

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** A repository with one commit per file set; returns the review of the last one. */
async function reviewOf(t, before, after, args = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causalloom-dossier-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.email', 'dev@example.com'); git(root, 'config', 'user.name', 'dev');
  for (const files of [before, after]) {
    for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), text); }
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'step');
  }
  const engine = new Engine(root);
  t.after(() => engine.close());
  return new CompactTools(engine).call('review', args);
}
const checks = text => text.split('\n').filter(line => line.includes('> CHECK'));

test('review prints the whole changed function, what it removed, and the lines that call it', async t => {
  const text = await reviewOf(t, {
    'src/price.ts': 'export function price(amount: number) {\n  if (amount < 0) throw new Error("negative");\n  const tax = amount * 0.2;\n  return amount + tax;\n}\n',
    'src/shop.ts': 'import { price } from "./price";\nexport const total = (items: number[]) => items.map(item => price(item - 5));\n'
  }, { 'src/price.ts': 'export function price(amount: number) {\n  const tax = amount * 0.25;\n  return amount + tax;\n}\n' });
  assert.match(text, /^HEAD~1 → working tree: 1 file/, 'with nothing beyond the default branch, the last commit is reviewed');
  assert.match(text, /- {3}if \(amount < 0\) throw/);
  assert.match(text, /2 \+ {3}const tax = amount \* 0\.25/);
  assert.match(text, /removed conditions, returns or error handling: if \(amount < 0\)/);
  assert.match(text, /src\/shop\.ts:2 .*price\(item - 5\)/);
});

test('review flags a result used unchecked where the rest of the code checks it', async t => {
  const caller = (name, body) => `from parser import parse_args\n\ndef ${name}(line):\n    options = parse_args(line)\n${body}`;
  const good = '    if options:\n        print(options.coin)\n';
  const before = { 'parser.py': 'def parse_args(line):\n    return None if line == "-h" else line\n', 'e.py': caller('e', good) };
  for (const name of ['a', 'b', 'c', 'd']) before[`${name}.py`] = caller(name, good);
  const text = await reviewOf(t, before, { 'e.py': caller('e', '    if options.coin:\n        print(options.coin)\n') });
  assert.equal(checks(text).length, 1);
  assert.match(checks(text)[0], /CHECK 5: uses the result of parse_args\(\) without a check; 4 of 4 other places check it first/);
});

test('review flags an identifier that is taken, a return that ends a loop, and stays quiet on ordinary code', async t => {
  const register = names => `import { register } from "./registry";\n${names.map(name => `register("${name}");`).join('\n')}\n`;
  const names = ['open', 'close', 'save', 'load', 'print', 'undo', 'redo', 'copy', 'paste'].map(name => `cmd.${name}`);
  const before = { 'src/registry.ts': 'export function register(id: string) { return id; }\n', 'src/a.ts': register(names), 'src/zoom.ts': register(['cmd.zoom']), 'src/loop.ts': 'export function each(items: { ok: boolean; run(): void }[]) {\n  for (const item of items) {\n    item.run();\n  }\n}\n' };
  const text = await reviewOf(t, before, { 'src/zoom.ts': register(['cmd.zoom', 'cmd.save']), 'src/loop.ts': before['src/loop.ts'].replace('    item.run();', '    if (!item.ok) {\n      return;\n    }\n    item.run();') });
  assert.equal(checks(text).length, 2);
  assert.match(text, /CHECK 4: return leaves the loop that starts on line 2/);
  assert.match(text, /CHECK 3: register\("cmd\.save"\) also appears at src\/a\.ts:4/);
  const calm = await reviewOf(t, before, { 'src/zoom.ts': register(['cmd.zoom', 'cmd.zoomOut']) });
  assert.deepEqual(checks(calm), []);
});

test('review names siblings the change leaves alone and folds a mirrored copy', async t => {
  const router = (name, body) => `import type { Router } from "./router";\nexport class ${name} implements Router {\n  constructor(private options: { strict: boolean }) {}\n  match(path: string) {\n${body}\n  }\n}\n`;
  const strict = '    if (this.options.strict) return path;\n    return path.replace(/x$/, "");';
  const files = { 'src/router.ts': 'export interface Router { match(path: string): string }\n', 'src/one.ts': router('One', strict), 'src/two.ts': router('Two', strict), 'src/three.ts': router('Three', '    return path;') };
  const change = router('Three', '    const clean = path.trim();\n    const lower = clean.toLowerCase();\n    return lower;');
  const text = await reviewOf(t, { ...files, 'dist/three.ts': files['src/three.ts'] }, { 'src/three.ts': change, 'dist/three.ts': change });
  assert.match(text, /2 siblings of Three\.match \(implement the same member\) not changed here: One\.match src\/one\.ts:4, Two\.match/);
  assert.match(text, /most siblings of Three\.match use these, it does not: options, strict/);
  assert.doesNotMatch(text, /### \d+\. dist\//);
});

test('review splits a large change into pages and says so', async t => {
  const big = seed => Object.fromEntries([1, 2, 3, 4].map(n => [`src/m${n}.ts`, Array.from({ length: 230 }, (_, i) => `export function f${n}_${i}(value: number) { return value * ${i + seed} + ${'1'.repeat(20)}; }`).join('\n')]));
  const text = await reviewOf(t, big(0), big(7));
  assert.match(text, /page 1 of \d/);
  assert.match(text, /PAGE 1 OF \d+\. Call review again with page: 2/);
});

test('a Rust path that starts with :: does not break the index', async t => {
  const text = await reviewOf(t, { 'Cargo.toml': '[package]\nname = "demo"\n', 'src/lib.rs': 'pub fn go(x: ::core::option::Option<u8>) -> u8 { x.unwrap_or(1) }\n' }, { 'src/lib.rs': 'pub fn go(x: ::core::option::Option<u8>) -> u8 { x.unwrap_or(2) }\n' });
  assert.match(text, /src\/lib\.rs:1-1/);
});
