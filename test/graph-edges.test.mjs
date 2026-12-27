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

test('Rust: receivers are typed by parameters, fields, return types, wrappers and patterns', async () => {
  const index = await build({ 'Cargo.toml': '[package]\nname = "w"\nversion = "0.1.0"\n', 'src/lib.rs': [
    'use std::sync::{Arc, Mutex};', 'use std::collections::HashMap;',
    'pub struct Wallet;', 'impl Wallet { pub fn new() -> Self { Wallet } pub fn deposit(&self) {} }',
    'pub struct Other;', 'impl Other { pub fn deposit(&self) {} }',
    'pub struct Bank { main: Wallet, all: Vec<Wallet>, by_name: HashMap<String, Wallet>, shared: Arc<Mutex<Wallet>> }',
    'pub enum Shape { Holds(Wallet), Named { w: Wallet }, Empty }',
    'pub fn param(w: &Wallet) { w.deposit(); }', 'pub fn local() { let w = Wallet::new(); w.deposit(); }',
    'pub fn boxed(w: Option<Box<Wallet>>) { w.unwrap().deposit(); }', 'pub fn iflet(w: Option<Wallet>) { if let Some(x) = w { x.deposit(); } }',
    'impl Bank {', '  pub fn field(&self) { self.main.deposit(); }', '  pub fn looped(&self) { for w in &self.all { w.deposit(); } }',
    '  pub fn closure(&self) { self.all.iter().for_each(|w| w.deposit()); }', '  pub fn mapped(&self) -> Option<()> { self.by_name.get("a")?.deposit(); None }',
    '  pub fn locked(&self) { self.shared.lock().unwrap().deposit(); }', '}',
    'pub fn matched(s: Shape) { match s { Shape::Holds(w) => w.deposit(), Shape::Named { w } => w.deposit(), Shape::Empty => {} } }',
    'pub fn shadowed(w: Wallet) { let w = Other; w.deposit(); }', 'pub fn unknown<T>(w: T) { let f = |x| x; f(w).deposit(); }',
    'pub fn in_macro(w: Wallet) { assert_eq!(w.deposit(), ()); }', ''
  ].join('\n') });
  assert.deepEqual(reached(index, find(index, 'Wallet.deposit'), 1), ['Bank.closure@1', 'Bank.field@1', 'Bank.locked@1', 'Bank.looped@1', 'Bank.mapped@1', 'boxed@1', 'iflet@1', 'in_macro@1', 'local@1', 'matched@1', 'param@1']);
  assert.deepEqual(reached(index, find(index, 'Other.deposit'), 1), ['shadowed@1']);
  const macroCall = index.facts.get('src/lib.rs').calls.find(call => call.name === 'w.deposit' && index.symbols.get(call.from).name === 'in_macro');
  assert.equal(macroCall.line, 23, 'positions inside macros map to the file');
  assert.equal(macroCall.column, 41);
});

test('Python: names defined through themselves, decorators, tuples, containers and self types', async () => {
  const index = await CodeIndex.build(snapshotFromFiles({
    'lib/core.py': `from typing import TYPE_CHECKING, Callable, Protocol, TypeVar
T = TypeVar("T")

class Url:
    def join(self, part) -> "Url": ...
    def host(self) -> str: ...

class Session:
    def __enter__(self: T) -> T:
        return self
    def send(self): ...

class Group:
    def command(self) -> Callable[[Callable], "Group"]: ...

def group() -> Callable[[Callable], Group] | Group: ...

class Step:
    def run(self): ...
    def pair(self) -> tuple[int, Url | None]: ...

class Pipeline:
    steps: dict[str, Step]
    def __init__(self, items: list[Step]):
        self.items = list(reversed(items))
    def go(self):
        for item in self.items:
            item.run()
        self.steps["a"].run()
        for name, step in self.steps.items():
            step.run()

if TYPE_CHECKING:
    class Factory(Protocol):
        def __call__(self) -> Session: ...
else:
    class Factory:
        pass
`,
    'lib/use.py': `from collections import deque
from lib.core import Url, Session, Step, Factory, group

def rebind():
    url = Url()
    url = url.join("a")
    url = url.join("b")
    return url.host()

def changes_type():
    value = Url()
    value = value.host()
    value.join("x")

def context():
    with Session() as session:
        session.send()

def made(factory: Factory):
    factory().send()

def unpack(step: Step):
    count, url = step.pair()
    url.host()

def queue(step: Step):
    todo = deque([step])
    todo.popleft().run()

@group()
def cli(): ...

@cli.command()
def sub(): ...
`
  }));
  const callers = name => index.callers([...index.symbols.values()].find(symbol => symbol.qualifiedName === name).id, { includeUses: true }).items.map(item => index.symbols.get(item.from).qualifiedName).sort();
  assert.deepEqual(callers('Url.host'), ['rebind', 'unpack'], 'a name whose type changes stays unknown');
  assert.deepEqual([...new Set(callers('Url.join'))], ['rebind']);
  assert.deepEqual(callers('Session.send'), ['context', 'made']);
  assert.deepEqual(callers('Step.run'), ['Pipeline.go', 'Pipeline.go', 'Pipeline.go']);
  assert.equal(callers('Group.command').length > 0, true, '@group() makes cli a Group');
  const popped = index.facts.get('lib/use.py').calls.find(call => call.name === 'todo.popleft().run');
  assert.equal(popped.resolution, 'unresolved', 'what a container hands back is unknown, not external');
});

test('a script .d.ts that adds to a package of the repository does not replace it', async () => {
  const index = await CodeIndex.build(snapshotFromFiles({
    'package.json': '{"workspaces":["packages/*"]}',
    'packages/core/package.json': '{"name":"@x/core","main":"src/index.ts"}',
    'packages/core/src/index.ts': 'export function make() {}\n',
    'packages/core/types/extra.d.ts': "declare module '@x/core' {\n  export interface Extra {}\n}\n",
    'packages/app/package.json': '{"name":"@x/app"}',
    'packages/app/src/a.ts': "import { make } from '@x/core';\nexport function start() { make(); }\n"
  }));
  const call = index.facts.get('packages/app/src/a.ts').calls[0];
  assert.equal(index.symbols.get(call.to)?.qualifiedName, 'make');
});

test('package names are read past array values', async () => {
  const snapshot = snapshotFromFiles({ 'Cargo.toml': '[package]\nauthors = ["A <a@b>"]\ncategories = ["x"]\nname = "cat"\n\n[dependencies]\nserde = "1"\n', 'src/lib.rs': 'pub fn show() {}\n', 'examples/one.rs': 'use cat::show;\nfn main() { show(); }\n', 'other/Cargo.toml': '[dependencies]\nname = "no"\n' });
  assert.deepEqual(snapshot.packages.map(item => item.name), ['cat', null]);
  const index = await CodeIndex.build(snapshot);
  assert.equal(index.facts.get('examples/one.rs').calls[0].resolution, 'resolved');
});
