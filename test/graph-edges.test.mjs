import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeIndex } from '../src/intel/code-index.mjs';
import { snapshotFromFiles } from '../src/snapshot.mjs';

const build = files => CodeIndex.build(snapshotFromFiles(files));
const find = (index, qualifiedName, kind) => [...index.symbols.values()].find(symbol => symbol.qualifiedName === qualifiedName && (!kind || symbol.kind === kind));
/** "name@depth" for everything that can reach `target`; possible chains are marked with "?". */
const reached = (index, target, maxDepth = 3) => {
  const { nodes } = index.transitiveCallers([target.id], { maxDepth });
  return [...nodes].filter(([id]) => id !== target.id).map(([id, info]) => `${index.symbols.get(id).qualifiedName}@${info.depth}${info.resolution === 'resolved' ? '' : '?'}`).sort();
};
const callees = (index, from) => (index.callsOut.get(from.id) ?? []).map(ref => index.call(ref)).map(call => [call.name, call.resolution, index.symbols.get(call.to)?.qualifiedName ?? null]);

test('TypeScript: a named closure reaches the function that creates it, and stops at the class boundary', async () => {
  const index = await build({ 'a.ts': 'export function low() {}\nexport function outer() { const cb = () => { low(); }; return cb; }\nexport function top() { return outer(); }\nexport function host() { class Local { m() { low(); } } return Local; }\n' });
  const result = reached(index, find(index, 'low'));
  assert.ok(result.includes('outer.cb@1') && result.includes('outer@1') && result.includes('top@2'), String(result));
  assert.ok(!result.some(item => item.startsWith('host@')), 'a method of a local class does not run when the class is created');
});

test('TypeScript: constructors are reached through new, super() and inherited constructors', async () => {
  const index = await build({ 'a.ts': 'function low() {}\nexport class Base { constructor() { low(); } }\nexport class Child extends Base {}\nexport class Sub extends Base { constructor() { super(); } }\nexport const a = () => new Base();\nexport const b = () => new Child();\nexport const c = () => new Sub();\n' });
  assert.deepEqual(reached(index, find(index, 'low')), ['Base.constructor@1', 'Sub.constructor@2', 'a@2', 'b@2', 'c@3']);
});

test('TypeScript: accessors, components, field initializers and values passed around', async () => {
  const index = await build({ 'a.tsx': 'function low() { return 1; }\nexport class Box { y = low(); get x() { return low(); } set x(v: number) {} }\nexport function reads(b: Box) { return b.x; }\nexport function writes(b: Box) { b.x = 2; }\nexport function makes() { return new Box(); }\nexport function Comp() { low(); return null; }\nexport function Page() { return <Comp />; }\nexport function register(bus: any) { bus.on("x", low); }\nexport function unrelated(o: { low: number }) { return o.low; }\n' });
  const result = reached(index, find(index, 'low'));
  for (const expected of ['Box.y@1', 'Box.x@1', 'reads@2', 'makes@2', 'Page@2']) assert.ok(result.includes(expected), `${expected} in ${result}`);
  for (const absent of ['writes', 'register', 'unrelated']) assert.ok(!result.some(item => item.startsWith(`${absent}@`)), `${absent} not in ${result}`);
  assert.deepEqual(reached(index, find(index, 'Box.x', 'setter')), ['writes@1']);
  const refs = index.valueReferences(find(index, 'low').id).map(use => index.symbols.get(use.from).qualifiedName);
  assert.deepEqual(refs, ['register'], 'passed as a value, reported separately from callers');
});

test('Python: a parameter or local variable hides a module-level name', async () => {
  const index = await build({ 'm.py': 'from other import helper\n\ndef charge(): pass\n\ndef by_param(charge):\n    charge()\n\ndef by_local():\n    charge = pick()\n    charge()\n\ndef by_loop(items):\n    for charge in items:\n        charge()\n\ndef real():\n    charge()\n\ndef imports_locally():\n    from third import thing\n    thing()\n\ndef elsewhere():\n    thing()\n\ndef uses_global():\n    global charge\n    charge()\n', 'other.py': 'def helper(): pass\n', 'third.py': 'def thing(): pass\n' });
  assert.deepEqual(reached(index, find(index, 'charge'), 1), ['real@1', 'uses_global@1']);
  assert.deepEqual(reached(index, find(index, 'thing'), 1), ['imports_locally@1']);
});

test('Python: receivers are typed by annotations, constructors, return types, self attributes and with', async () => {
  const index = await build({ 'w.py': [
    'from __future__ import annotations', 'import typing as t',
    'class Wallet:', '    def deposit(self): pass', '    def __enter__(self) -> Wallet: return self', '    def __exit__(self, *a): pass',
    'def make() -> Wallet: return Wallet()', 'def evident():', '    w = Wallet()', '    return w',
    'def annotated(w: Wallet): w.deposit()', 'def optional(w: t.Optional["Wallet"]): w.deposit()', 'def union(w: Wallet | None): w.deposit()',
    'def built():', '    w = Wallet()', '    w.deposit()', 'def returned(): make().deposit()', 'def inferred(): evident().deposit()',
    'def context():', '    with Wallet() as w:', '        w.deposit()', 'def looped(ws: list[Wallet]):', '    for w in ws:', '        w.deposit()',
    'class Holder:', '    def __init__(self, w: Wallet):', '        self.w = w', '    def go(self): self.w.deposit()',
    'def unknown(w): w.deposit()', 'def conflicting(flag):', '    w = Wallet()', '    w = other()', '    w.deposit()',
    'def ambiguous(w: Wallet | Holder): w.deposit()', ''
  ].join('\n') });
  assert.deepEqual(reached(index, find(index, 'Wallet.deposit'), 1), ['Holder.go@1', 'annotated@1', 'built@1', 'context@1', 'inferred@1', 'looped@1', 'optional@1', 'returned@1', 'union@1']);
});

test('Python: inherited constructors, properties, overloads, star imports and pytest fixtures', async () => {
  const index = await build({
    'lib.py': 'import typing as t\n\nclass Base:\n    def __init__(self): setup()\n    @property\n    def size(self): return measure()\n\nclass Child(Base): pass\n\ndef setup(): pass\ndef measure(): return 1\n\n@t.overload\ndef parse(x: int) -> int: ...\n@t.overload\ndef parse(x: str) -> str: ...\ndef parse(x): return x\n',
    'use.py': 'from lib import *\n\ndef make(): return Child()\ndef reads(c: Child): return c.size\ndef parses(): parse(1)\n',
    'tests/conftest.py': 'import pytest\nfrom lib import Child\n\n@pytest.fixture\ndef child(): return Child()\n',
    'tests/test_a.py': 'def test_size(child): assert child.size\n'
  });
  assert.deepEqual(reached(index, find(index, 'setup'), 2), ['Base.__init__@1', 'child@2', 'make@2']);
  assert.deepEqual(reached(index, find(index, 'measure'), 2), ['Base.size@1', 'reads@2', 'test_size@2']);
  assert.equal([...index.symbols.values()].filter(symbol => symbol.name === 'parse').length, 1, 'overload stubs are not separate functions');
  assert.deepEqual(callees(index, find(index, 'parses')), [['parse', 'resolved', 'parse']]);
});
