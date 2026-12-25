/**
 * The LSP client and the semantic cross-check against real language servers.
 * Each test is skipped, with the reason, when its server is not installed:
 * these are optional external tools, not dependencies of CausalLoom.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crossCheck } from '../eval/semantic-crosscheck.mjs';

const installed = command => spawnSync(command, ['--version'], { encoding: 'utf8' }).status === 0;
const hasPyright = installed('pyright') && spawnSync('pyright-langserver', ['--help'], { encoding: 'utf8', timeout: 20000 }).error === undefined;
const hasRustAnalyzer = installed('rust-analyzer') && installed('cargo');

async function writeTree(root, files) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
}

test('Pyright resolves a method call on an inferred type that the syntactic resolver leaves unresolved', { skip: hasPyright ? false : 'pyright-langserver is not installed', timeout: 120000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xc-py-'));
  try {
    await writeTree(root, {
      'pkg/__init__.py': '',
      'pkg/greet.py': 'class Greeter:\n    def hello(self, name):\n        return "hi " + name\n\n\ndef make():\n    return Greeter()\n',
      'pkg/use.py': 'from pkg.greet import make\n\n\ndef run():\n    g = {"a": make()}["a"]\n    return g.hello("x")\n'
    });
    const result = await crossCheck(root, { language: 'python' });
    assert.equal(result.counts.disagree, 0);
    assert.ok(result.counts.agree >= 2, `make() and Greeter() agree: ${JSON.stringify(result.counts)}`);
    assert.equal(result.counts.gain, 1, 'g.hello() needs the element type of a dict literal');
    assert.equal(result.examples.gain[0].call, 'g.hello');
    assert.match(result.examples.gain[0].server, /^Greeter\.hello /);
    assert.equal(result.examples.gain[0].ours, 'unresolved');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rust-analyzer resolves a method call on a local value that the syntactic resolver leaves unresolved', { skip: hasRustAnalyzer ? false : 'rust-analyzer or cargo is not installed', timeout: 300000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xc-rs-'));
  try {
    await writeTree(root, {
      'Cargo.toml': '[package]\nname = "xc"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n',
      'src/lib.rs': 'pub mod counter;\n\npub fn total() -> u32 {\n    let make = || counter::Counter::new();\n    let mut c = make();\n    c.bump();\n    helper(c.value())\n}\n\nfn helper(x: u32) -> u32 {\n    x + 1\n}\n',
      'src/counter.rs': 'pub struct Counter {\n    n: u32,\n}\n\nimpl Counter {\n    pub fn new() -> Self {\n        Counter { n: 0 }\n    }\n\n    pub fn bump(&mut self) {\n        self.n += 1;\n    }\n\n    pub fn value(&self) -> u32 {\n        self.n\n    }\n}\n'
    });
    const result = await crossCheck(root, { language: 'rust' });
    assert.equal(result.counts.disagree, 0);
    assert.ok(result.counts.agree >= 2, `Counter::new and helper agree: ${JSON.stringify(result.counts)}`);
    const gains = result.examples.gain.map(item => item.call).sort();
    assert.deepEqual(gains, ['c.bump', 'c.value'], 'a value returned by a closure needs inference');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
