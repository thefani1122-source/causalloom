import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { typeOf } from '../src/languages/typed/adapter.mjs';

/** Calls of a small project as `file:line callee -> Target`, unresolved ones without a target. */
async function callsOf(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causalloom-typed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), text); }
  const engine = new Engine(root, { cacheDir: false });
  t.after(() => engine.close());
  const index = await engine.refresh();
  const calls = new Map();
  for (const [file, facts] of index.facts) for (const call of facts.calls) calls.set(`${file}:${call.line} ${call.name}`, call.to ? `${index.symbols.get(call.to).file}#${index.symbols.get(call.to).qualifiedName}` : call.resolution);
  return { index, calls };
}

test('type text is reduced to the name that owns the members', () => {
  assert.deepEqual(['*st.Repo', 'const Repo&', 'Repo?', 'Task<Repo>', 'std::unique_ptr<Repo>', '\\App\\Repo', 'Repo|null'].map(typeOf), ['st.Repo', 'Repo', 'Repo', 'Repo', 'Repo', 'App.Repo', 'Repo']);
  assert.deepEqual(['[]*Repo', 'map[string]Repo', 'List<Repo>', 'Repo[]', '[Repo]', 'Dictionary<string, Repo>'].map(typeOf), Array(6).fill('[]Repo'));
  assert.deepEqual(['func(a int) Repo', '(Int) -> Repo', ''].map(typeOf), [null, null, null]);
});

test('Go: receivers, packages known by their own name, embedded types, elements and structural interfaces', async t => {
  const { index, calls } = await callsOf(t, {
    'go.mod': 'module example.com/app/v2\n\ngo 1.22\n',
    'store/store.go': 'package store\n\ntype Base struct{}\n\nfunc (b *Base) Log() {}\n\ntype Repo struct{ Base }\n\nfunc (r *Repo) Save(id string) error { return nil }\n\nfunc Open() (*Repo, error) { return &Repo{}, nil }\n',
    'other/other.go': 'package other\n\ntype Disk struct{}\n\nfunc (d Disk) Save(a, b string) error { return nil }\n',
    'main.go': 'package app\n\nimport (\n\t"fmt"\n\t"example.com/app/v2/store"\n)\n\ntype Saver interface{ Save(id string) error }\n\ntype Shop struct {\n\trepos []*store.Repo\n\tsaver Saver\n}\n\nfunc (s *Shop) Run() {\n\tr, _ := store.Open()\n\tr.Save("1")\n\tr.Log()\n\tfor _, item := range s.repos {\n\t\titem.Save("2")\n\t}\n\ts.repos[0].Save("3")\n\ts.saver.Save("4")\n\tfmt.Println("x")\n}\n'
  });
  assert.equal(calls.get('main.go:16 store.Open'), 'store/store.go#Open');
  assert.equal(calls.get('main.go:17 r.Save'), 'store/store.go#Repo.Save');
  assert.equal(calls.get('main.go:18 r.Log'), 'store/store.go#Base.Log');
  assert.equal(calls.get('main.go:20 item.Save'), 'store/store.go#Repo.Save');
  assert.equal(calls.get('main.go:22 s.repos[0].Save'), 'store/store.go#Repo.Save');
  assert.equal(calls.get('main.go:23 s.saver.Save'), 'main.go#Saver.Save');
  assert.equal(calls.get('main.go:24 fmt.Println'), 'external');
  const contract = [...index.symbols.values()].find(symbol => symbol.qualifiedName === 'Saver.Save');
  assert.deepEqual((index.implementations.get(contract.id) ?? []).map(id => index.symbols.get(id).qualifiedName), ['Repo.Save'], 'Disk.Save takes two arguments and is no Saver');
});

test('Java and Kotlin call each other; same-named types of other packages are not mixed up', async t => {
  const { calls } = await callsOf(t, {
    'src/a/store/Repo.java': 'package a.store;\npublic class Repo {\n  public void save(String id) {}\n  public void save(String id, int n) {}\n}\n',
    'src/a/other/Repo.java': 'package a.other;\npublic class Repo { public void save(String id) {} }\n',
    'src/a/shop/Cart.java': 'package a.shop;\nimport a.store.Repo;\nimport java.util.List;\npublic class Cart {\n  private final Repo repo;\n  Cart(Repo repo) { this.repo = repo; }\n  void pay(List<Repo> all) {\n    repo.save("1");\n    this.repo.save("1", 2);\n    all.get(0).save("3");\n    for (Repo r : all) { r.save("4"); }\n    var c = new Cart(repo);\n    c.pay(all);\n    all.size();\n  }\n}\n',
    'src/a/shop/Desk.kt': 'package a.shop\nimport a.store.Repo\nclass Desk(private val repo: Repo) {\n  fun run(cart: Cart) {\n    repo.save("1")\n    cart.pay(listOf(repo))\n    val d = Desk(repo)\n    d.run(cart)\n  }\n}\n'
  });
  assert.equal(calls.get('src/a/shop/Cart.java:8 repo.save'), 'src/a/store/Repo.java#Repo.save');
  assert.equal(calls.get('src/a/shop/Cart.java:9 this.repo.save'), 'src/a/store/Repo.java#Repo.save');
  assert.equal(calls.get('src/a/shop/Cart.java:10 all.get(0).save'), 'src/a/store/Repo.java#Repo.save');
  assert.equal(calls.get('src/a/shop/Cart.java:11 r.save'), 'src/a/store/Repo.java#Repo.save');
  assert.equal(calls.get('src/a/shop/Cart.java:13 c.pay'), 'src/a/shop/Cart.java#Cart.pay');
  assert.equal(calls.get('src/a/shop/Cart.java:14 all.size'), 'external');
  assert.equal(calls.get('src/a/shop/Desk.kt:5 repo.save'), 'src/a/store/Repo.java#Repo.save');
  assert.equal(calls.get('src/a/shop/Desk.kt:6 cart.pay'), 'src/a/shop/Cart.java#Cart.pay');
  assert.equal(calls.get('src/a/shop/Desk.kt:8 d.run'), 'src/a/shop/Desk.kt#Desk.run');
});

test('C#, PHP, Swift, Ruby and C++ resolve a member through the declared or constructed type', async t => {
  const { calls } = await callsOf(t, {
    'cs/Repo.cs': 'namespace App.Store;\npublic class Repo { public Task Save(string id) { return null; } }\n',
    'cs/Cart.cs': 'using App.Store;\nnamespace App.Shop;\npublic class Cart {\n  private readonly Repo _repo;\n  public async Task Pay(string id) {\n    await _repo.Save(id);\n    var c = new Cart();\n    c.Pay(id);\n  }\n}\n',
    'php/Repo.php': '<?php\nnamespace App\\Store;\nclass Repo { public function save($id) {} public static function make() {} }\n',
    'php/Cart.php': '<?php\nnamespace App\\Shop;\nuse App\\Store\\Repo as R;\nclass Cart {\n  public function __construct(private R $repo) {}\n  public function pay($id) {\n    $this->repo->save($id);\n    R::make();\n  }\n}\n',
    'swift/Repo.swift': 'class Repo { func save(_ id: String) {} }\n',
    'swift/Cart.swift': 'class Cart {\n  let repo: Repo\n  init(repo: Repo) { self.repo = repo }\n  func pay(id: String) {\n    self.repo.save(id)\n    let c = Cart(repo: repo)\n    c.pay(id: id)\n  }\n}\n',
    'rb/cart.rb': 'class Repo\n  def save(id); end\nend\nclass Cart\n  def initialize\n    @repo = Repo.new\n  end\n  def pay(id)\n    @repo.save(id)\n    unknown.save(id)\n  end\nend\n',
    'cpp/repo.h': 'class Repo { public: void save(const char* id); };\nstatic inline int size(int n) { return n; }\n',
    'cpp/repo.cpp': '#include "repo.h"\nvoid Repo::save(const char* id) {}\n',
    'cpp/cart.cpp': '#include "repo.h"\nint pay(Repo* repo) {\n  repo->save("1");\n  auto made = new Repo();\n  made->save("2");\n  return size(1);\n}\n'
  });
  assert.equal(calls.get('cs/Cart.cs:6 _repo.Save'), 'cs/Repo.cs#Repo.Save');
  assert.equal(calls.get('cs/Cart.cs:8 c.Pay'), 'cs/Cart.cs#Cart.Pay');
  assert.equal(calls.get('php/Cart.php:7 $this->repo->save'), 'php/Repo.php#Repo.save');
  assert.equal(calls.get('php/Cart.php:8 R::make'), 'php/Repo.php#Repo.make');
  assert.equal(calls.get('swift/Cart.swift:5 self.repo.save'), 'swift/Repo.swift#Repo.save');
  assert.equal(calls.get('swift/Cart.swift:7 c.pay'), 'swift/Cart.swift#Cart.pay');
  assert.equal(calls.get('rb/cart.rb:9 @repo.save'), 'rb/cart.rb#Repo.save');
  assert.equal(calls.get('rb/cart.rb:10 unknown.save'), 'unresolved', 'a receiver of unknown type is not matched by name');
  assert.equal(calls.get('cpp/cart.cpp:3 repo->save'), 'cpp/repo.cpp#Repo.save', 'the definition, not the declaration in the header');
  assert.equal(calls.get('cpp/cart.cpp:5 made->save'), 'cpp/repo.cpp#Repo.save');
  assert.equal(calls.get('cpp/cart.cpp:6 size'), 'cpp/repo.h#size');
});

test('facts read back from the cache resolve names that Object also has', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causalloom-typed-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'A.java'), 'class A {\n  String toString(int a) { return ""; }\n  void go() { toString(1); constructor(); }\n}\n');
  for (let run = 0; run < 2; run++) {
    const engine = new Engine(root, { cacheDir: path.join(root, '.cache') });
    const index = await engine.refresh();
    assert.equal(index.facts.get('A.java').calls[0].resolution, 'resolved');
    await engine.close();
  }
});
