/**
 * One adapter for languages that write their types down: Go, Java, Kotlin, C#,
 * PHP, Swift, C, C++, and Ruby as far as constructor calls carry it.
 *
 * A grammar description (specs.mjs) turns syntax into symbols, typed names and
 * calls. The code here is the same for every language: it finds the type of a
 * receiver from declarations, constructor calls and return types, then looks
 * the member up in that type and its supertypes. No compiler runs, so every
 * relation is heuristic evidence; a receiver whose type is not written anywhere
 * stays unresolved rather than being matched by name.
 */
import path from 'node:path';
import { emptyFacts, EVIDENCE, LEVEL, makeOrdinalCounter, moduleSymbolId, normalizeSignature, RESOLUTION, symbolId, textHash } from '../contract.mjs';
import { endLineOf, lineOf, loadGrammar, spanOfNode, withTree } from '../treesitter.mjs';

const CALLABLES = new Set(['function', 'method', 'constructor', 'method-signature', 'getter', 'setter']);
const TYPES = new Set(['class', 'interface', 'struct', 'enum', 'trait', 'type', 'namespace']);
/** Generic types that stand for their argument when a member is called on them or they are awaited. */
const WRAPPERS = new Set(['Task', 'ValueTask', 'Optional', 'Lazy', 'Provider', 'ObjectProvider', 'unique_ptr', 'shared_ptr', 'weak_ptr', 'Mono', 'Deferred', 'StateObject', 'ObservedObject']);

const LISTS = /^(?:List|ArrayList|LinkedList|Set|HashSet|Collection|Iterable|Iterator|Queue|Deque|Stream|Sequence|MutableList|MutableSet|Array|IEnumerable|IAsyncEnumerable|IList|ICollection|IReadOnlyList|IReadOnlyCollection|ISet|DbSet|IQueryable|vector|deque|list|set|span|array)$/;
const MAPS = /^(?:Map|HashMap|ConcurrentHashMap|LinkedHashMap|TreeMap|MutableMap|Dictionary|IDictionary|IReadOnlyDictionary|ConcurrentDictionary|map|unordered_map)$/;
/** Methods of a standard collection that hand out one of its elements. */
const ELEMENT_METHODS = /^(?:get|first|last|next|getFirst|getLast|firstOrNull|lastOrNull|First|Last|FirstOrDefault|LastOrDefault|Single|SingleOrDefault|FirstOrDefaultAsync|SingleOrDefaultAsync|pop|peek|poll|remove|front|back|at|find|random|getOrDefault|getValue)$/;

/** The type a declaration names, as `Name` or `qualifier.Name`, `[]Name` for a collection of them; null for functions and primitives. */
export function typeOf(text) {
  let type = String(text ?? '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*:\s*/, '').replace(/\b(?:const|volatile|final|readonly|struct|enum|mutable|static|some|any|inout|ref|out|in|unowned|weak)\s+/g, '').replace(/@\w+\s*/g, '').trim();
  const items = /^\[[^\]:]*\](.+)$/s.exec(type) ?? /^map\[[^\]]*\](.+)$/s.exec(type) ?? /^(?:<-)?chan\s+(.+)$/s.exec(type) ?? /^(.+)\[\]\??$/s.exec(type) ?? /^\[([^:\]]+)\][?!]?$/s.exec(type) ?? /^\[[^:\]]+:\s*(.+)\][?!]?$/s.exec(type);
  if (items) { const element = typeOf(items[1]); return element && !element.startsWith('[]') ? `[]${element}` : null; }
  if (/^func\b|->|=>|^\(/.test(type)) return null;
  type = type.replace(/[*&?!\s]+$/g, '').replace(/^[*&?\\\s]+/g, '');
  const generic = /^([\w.:\\]+)\s*[<[](.*)[>\]]$/s.exec(type);
  if (generic) {
    const outer = generic[1].split(/[.\\]|::/).at(-1);
    if (LISTS.test(outer) || MAPS.test(outer)) { const element = typeOf(MAPS.test(outer) ? generic[2].slice(generic[2].indexOf(',') + 1) : generic[2]); return element && !element.startsWith('[]') ? `[]${element}` : null; }
    return WRAPPERS.has(outer) && !generic[2].includes(',') ? typeOf(generic[2]) : generic[1].replace(/::|\\/g, '.');
  }
  type = type.split('|').map(part => part.trim()).filter(part => part !== 'null')[0] ?? '';
  return /^[A-Za-z_][\w.:\\]*$/.test(type) ? type.replace(/::|\\/g, '.') : null;
}
const last = name => name.split('.').at(-1);

function consumptionOf(node) {
  const type = node.parent?.type ?? '';
  if (type === 'expression_statement' || type === 'statements' || type === 'block' || type === 'body_statement') return 'statement';
  if (/return|jump_expression|control_transfer/.test(type)) return 'return';
  if (/await/.test(type)) return 'await';
  if (/argument/.test(type)) return 'argument';
  if (/declarator|assignment|equals_value|property_declaration|var_declaration/.test(type)) return 'assigned';
  return 'other';
}

function extract(filePath, content, language, spec, parser, adapter) {
  const facts = emptyFacts(filePath, language, null, adapter);
  const env = Object.create(null); // owner id -> name -> [declared type | null, initial expression | null]
  facts.pkg = '';
  facts.extensions = [];
  withTree(parser, content, tree => {
    const root = tree.rootNode;
    const nextOrdinal = makeOrdinalCounter();
    const module = {
      id: moduleSymbolId(language, filePath), name: path.posix.basename(filePath), qualifiedName: '<module>', kind: 'module', language, file: filePath,
      startLine: 1, startColumn: 1, endLine: endLineOf(root), endColumn: 1, container: null, exported: null, signature: '', bodyHash: textHash(content)
    };
    facts.symbols.push(module);
    const byId = new Map([[module.id, module]]);
    const add = (node, owner, { name, kind, ownerName, exported, ...extra }) => {
      const prefix = ownerName ?? (owner.kind === 'module' ? '' : owner.qualifiedName);
      const qualifiedName = prefix ? `${prefix}.${name}` : name;
      const symbol = {
        id: symbolId(language, filePath, qualifiedName, kind, nextOrdinal(qualifiedName, kind)), name, qualifiedName, kind, language, file: filePath,
        ...spanOfNode(node), container: owner.id, exported: exported ?? true, visibility: exported === false ? 'private' : 'public', bodyHash: textHash(node.text), ...extra
      };
      facts.symbols.push(symbol);
      byId.set(symbol.id, symbol);
      return symbol;
    };
    const signature = (node, body) => normalizeSignature(content.slice(spec.headerStart?.(node) ?? node.startIndex, body ? body.startIndex : node.endIndex).replace(/[\s{=:]+$/, ''));
    const callableOf = owner => { let scope = owner; while (scope && !CALLABLES.has(scope.kind) && !TYPES.has(scope.kind) && scope.kind !== 'module') scope = byId.get(scope.container); return scope ?? module; };
    const declare = (owner, { name, type = null, value = null, expr = null }) => {
      if (!name) return;
      const names = (env[owner.id] ??= Object.create(null));
      const entry = [type ? typeOf(type) ?? '?' : null, expr ?? (value ? spec.expr(value) : null)];
      // One name, two types in one function: neither can be trusted.
      if (names[name] && JSON.stringify(names[name]) !== JSON.stringify(entry)) { if (names[name][0] && !entry[0]) return; names[name] = names[name][0] || !entry[0] ? names[name] : entry; if (names[name][0] && entry[0] && names[name][0] !== entry[0]) names[name] = ['?', null]; return; }
      names[name] = entry;
    };

    // Source order matters only for ordinals, so siblings are pushed in reverse.
    const stack = [[root, module]];
    while (stack.length) {
      const [node, owner] = stack.pop();
      let inner = owner;
      const type = spec.type?.(node, owner);
      const fn = type ? null : spec.func?.(node, owner, byId);
      if (type) {
        const { bases = [], body, ...rest } = type;
        inner = add(node, owner, { ...rest, signature: signature(node, body) });
        for (const base of bases) if (typeOf(base.name)) facts.heritage.push({ from: inner.id, kind: base.kind ?? 'extends', name: typeOf(base.name), line: base.line ?? lineOf(node) });
      } else if (fn) {
        const { params = [], returns, body, receiver, extends: extended, variadic, ...rest } = fn;
        const required = params.filter(item => !item.optional).length;
        inner = add(node, owner, { ...rest, signature: signature(node, body), params: { min: required, max: variadic ? null : params.length, names: params.map(item => item.name) }, ...(returns && typeOf(returns) ? { returns: typeOf(returns) } : {}) });
        if (extended && typeOf(extended)) { facts.extensions.push([typeOf(extended), inner.id]); declare(inner, { name: 'this', type: extended }); }
        if (receiver) declare(inner, receiver);
        for (const item of params) { declare(inner, item); if (item.field) declare(owner, item); }
      }
      for (const item of spec.vars?.(node, owner) ?? []) {
        const scope = item.field ? (function up(s) { while (s && !TYPES.has(s.kind)) s = byId.get(s.container); return s ?? owner; })(owner) : callableOf(owner);
        declare(scope, item);
        if (item.symbol && (TYPES.has(owner.kind) || owner.kind === 'module')) add(node, owner, { name: item.name, kind: TYPES.has(owner.kind) ? 'field' : 'variable', exported: item.exported, signature: normalizeSignature(node.text, 160) });
      }
      for (const item of spec.imports?.(node) ?? []) facts.imports.push({ specifier: item.path, kind: 'import', names: [{ imported: item.wildcard ? '*' : last(item.path.replace(/[\\/]|::/g, '.')), local: item.alias ?? last(item.path.replace(/[\\/]|::/g, '.')), ...(item.alias ? { explicit: true } : {}) }], line: lineOf(node) });
      const pkg = spec.pkg?.(node);
      if (pkg) facts.pkg = pkg.replace(/\\|::/g, '.');
      for (const base of (TYPES.has(owner.kind) && spec.mixins?.(node)) || []) facts.heritage.push({ from: owner.id, kind: 'extends', name: base.replace(/::|\\/g, '.'), line: lineOf(node) });
      const call = spec.call?.(node);
      if (call) {
        const callee = call.construct ? ['new', typeOf(call.construct)] : call.implied ? ['n', call.implied] : spec.expr(call.fn, true);
        const text = (call.construct ?? call.name ?? call.fn?.text ?? call.implied).replace(/\s+/g, '').slice(0, 120);
        if (callee) facts.calls.push({
          from: inner.id, name: text, member: callee[0] === 'a' ? callee[2] : callee[0] === 'n' ? callee[1] : callee[0] === 'new' ? null : null,
          receiver: call.receiver?.text.replace(/\s+/g, '').slice(0, 80) ?? null, construct: Boolean(call.construct),
          line: lineOf(call.at ?? node), column: node.startPosition.column + 1, endLine: endLineOf(node), argCount: call.args ?? 0, spread: Boolean(call.spread),
          consumption: consumptionOf(node), callee, ...(call.implied ? { implied: true } : {}),
          resolution: RESOLUTION.UNRESOLVED, method: 'not-yet-resolved', evidence: EVIDENCE.HEURISTIC
        });
      }
      const children = node.namedChildren;
      for (let index = children.length - 1; index >= 0; index--) if (children[index]) stack.push([children[index], inner]);
    }
  });
  facts.env = env;
  return facts;
}

function resolveAll(localFacts, { contents = {} } = {}, specOf, id) {
  const symbols = new Map();
  const typesByName = new Map();
  const functionsByName = new Map();
  const pkgOf = file => localFacts.get(file)?.pkg ?? '';
  const dirOf = file => path.posix.dirname(file);
  const push = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
  const goModules = Object.entries(contents).filter(([file]) => /(?:^|\/)go\.mod$/.test(file)).map(([file, text]) => ({ dir: dirOf(file) === '.' ? '' : dirOf(file), module: /^\s*module\s+(\S+)/m.exec(text)?.[1] })).filter(item => item.module).sort((a, b) => b.module.length - a.module.length);
  const goDir = specifier => { for (const { dir, module } of goModules) if (specifier === module || specifier.startsWith(`${module}/`)) return path.posix.join(dir, specifier.slice(module.length + 1)) || '.'; return null; };

  // A Go import is known by the name of the package it finds (`…/chi/v5` is `chi`), not by its path.
  const packageNames = new Map();
  for (const [file, facts] of localFacts) if (facts.pkg && !/_test$/.test(facts.pkg)) packageNames.set(dirOf(file), facts.pkg);
  // Methods written outside their type (Go, C++) and functions declared once and defined elsewhere.
  const defined = new Set();
  for (const facts of localFacts.values()) for (const symbol of facts.symbols) if (['method', 'constructor'].includes(symbol.kind) && !symbol.declaration) defined.add(symbol.qualifiedName);
  const output = new Map();
  for (const [file, facts] of localFacts) {
    const { env, callee, extensions, pkg, ...rest } = facts;
    const kept = facts.symbols.filter(symbol => !(symbol.declaration && defined.has(symbol.qualifiedName))).map(symbol => ({ ...symbol }));
    output.set(file, { ...rest, symbols: kept, calls: [], uses: [], heritage: [], imports: [] });
    for (const symbol of kept) {
      symbols.set(symbol.id, symbol);
      if (TYPES.has(symbol.kind) && symbol.kind !== 'namespace') push(typesByName, symbol.name, symbol);
      else if (symbol.kind === 'function') push(functionsByName, symbol.name, symbol);
    }
  }
  const importsOf = new Map([...localFacts].map(([file, facts]) => [file, facts.imports.map(item => ({ explicit: item.names[0].explicit, path: item.specifier.replace(/[\\/]|::/g, '.').replace(/^\./, ''), raw: item.specifier, local: item.names[0].local, wildcard: item.names[0].imported === '*' }))]));
  for (const [file, list] of importsOf) if (specOf(file).scope === 'directory') for (const item of list) {
    if (item.explicit) continue;
    const dir = goDir(item.raw);
    item.local = (dir && packageNames.get(dir)) ?? item.raw.split('/').filter(part => !/^v\d+$/.test(part)).at(-1).replace(/^go-|[.-]go$|\.v\d+$/g, '');
  }
  const enclosingTypes = symbol => { const out = []; for (let at = symbol; at; at = symbols.get(at.container)) if (TYPES.has(at.kind)) out.push(at); return out; };
  const namespaceOf = symbol => { const outer = symbol.qualifiedName.split('.').slice(0, -1).join('.'); return [pkgOf(symbol.file), outer].filter(Boolean).join('.'); };

  /** The project type a written name means in `file`; 'external' when the name is bound outside the project. */
  const typeMemo = new Map();
  const resolveType = (name, file) => {
    if (!name || name === '?' || name.startsWith('[]')) return null;
    const key = `${file}\0${name}`;
    if (!typeMemo.has(key)) typeMemo.set(key, findType(name, file));
    return typeMemo.get(key);
  };
  const findType = (name, file) => {
    const spec = specOf(file);
    const simple = last(name);
    const qualifier = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : '';
    const imports = importsOf.get(file) ?? [];
    let candidates = typesByName.get(simple) ?? [];
    if (spec.scope === 'directory') { // Go: a type is in this package, or in the package its qualifier imports
      const bound = qualifier ? imports.find(item => item.local === qualifier) : null;
      const dir = qualifier ? bound && goDir(bound.raw) : dirOf(file);
      candidates = dir ? candidates.filter(symbol => dirOf(symbol.file) === dir) : [];
      return candidates[0] ?? (qualifier && !dir ? 'external' : /^[a-z]/.test(simple) ? 'external' : null);
    }
    const alias = imports.find(item => item.local === simple && !item.wildcard && last(item.path) !== simple);
    if (alias && !qualifier) return findType(alias.path, file);
    if (!candidates.length) return 'external';
    const full = symbol => [namespaceOf(symbol), symbol.name].filter(Boolean).join('.');
    if (qualifier) { const exact = candidates.filter(symbol => full(symbol) === name || full(symbol).endsWith(`.${name}`)); if (!exact.length) return spec.scope === 'package' ? 'external' : null; candidates = exact; }
    const explicit = imports.find(item => !item.wildcard && last(item.path) === simple);
    if (explicit && !qualifier && spec.scope === 'package') { const bound = candidates.filter(symbol => full(symbol) === explicit.path); return bound[0] ?? 'external'; }
    const score = symbol => symbol.file === file ? 4 : namespaceOf(symbol) === pkgOf(file) && spec.pkg ? 3 : imports.some(item => namespaceOf(symbol) === item.path || (item.wildcard && namespaceOf(symbol) === item.path.replace(/\.\*$/, ''))) ? 2 : pkgOf(symbol.file) && pkgOf(file).startsWith(`${pkgOf(symbol.file)}.`) && spec.scope !== 'package' ? 1 : dirOf(symbol.file) === dirOf(file) ? 1 : 0;
    const best = Math.max(...candidates.map(score));
    if (best === 0 && spec.scope === 'package' && !qualifier) return 'external';
    const found = candidates.filter(symbol => score(symbol) === best);
    // Reopened and partial types share one full name; anything else with two owners is unknown.
    return found.length === 1 || new Set(found.map(full)).size === 1 ? found[0] : spec.scope === 'global' ? found.find(symbol => symbol.qualifiedName === name) ?? null : null;
  };

  // A type is one thing even when it is written in several places (partial, extension, reopened class).
  const groupKey = symbol => specOf(symbol.file).scope === 'directory' ? `${dirOf(symbol.file)}\0${symbol.name}` : `${pkgOf(symbol.file)}\0${symbol.qualifiedName}`;
  const members = new Map();
  const groups = new Map();
  for (const symbol of symbols.values()) if (TYPES.has(symbol.kind)) push(groups, groupKey(symbol), symbol);
  const groupOf = symbol => groups.get(groupKey(symbol)) ?? [symbol];
  for (const symbol of symbols.values()) {
    if (symbol.ownerType) {
      const owner = resolveType(symbol.ownerType, symbol.file);
      if (owner && owner !== 'external') symbol.container = owner.id;
      delete symbol.ownerType;
    }
  }
  for (const symbol of symbols.values()) {
    const owner = symbols.get(symbol.container);
    if (owner && TYPES.has(owner.kind)) { const key = groupKey(owner); if (!members.has(key)) members.set(key, new Map()); push(members.get(key), symbol.name, symbol); }
  }
  const extensionMembers = new Map();
  for (const [file, facts] of localFacts) for (const [name, symbol] of facts.extensions) { const type = resolveType(name, file); if (type && type !== 'external' && symbols.has(symbol)) push(extensionMembers, `${groupKey(type)}\0${symbols.get(symbol).name}`, symbols.get(symbol)); }

  const supers = new Map();
  for (const [file, facts] of localFacts) for (const edge of facts.heritage) {
    const from = symbols.get(edge.from);
    if (!from) continue;
    const target = resolveType(edge.name, file);
    const kind = target && target !== 'external' && ['interface', 'trait'].includes(target.kind) && !['interface', 'trait'].includes(from.kind) ? 'implements' : edge.kind;
    const same = target && target !== 'external' && groupKey(target) === groupKey(from);
    if (!same) output.get(file).heritage.push({ ...edge, kind, ...(target && target !== 'external' ? { to: target.id } : {}), resolution: target === 'external' ? RESOLUTION.EXTERNAL : target ? RESOLUTION.RESOLVED : RESOLUTION.UNRESOLVED, evidence: EVIDENCE.HEURISTIC });
    if (!same) push(supers, groupKey(from), target && target !== 'external' ? target : 'external');
  }
  // Go: a type satisfies an interface by having its methods, not by naming it.
  if ([...localFacts.keys()].some(file => specOf(file).structural)) {
    const methodsOf = symbol => new Map([...(members.get(groupKey(symbol)) ?? [])].filter(([, list]) => CALLABLES.has(list[0].kind)).map(([name, list]) => [name, list[0]]));
    const concrete = [...symbols.values()].filter(symbol => ['struct', 'type'].includes(symbol.kind)).map(symbol => [symbol, methodsOf(symbol)]).filter(([, methods]) => methods.size);
    for (const contract of symbols.values()) {
      if (contract.kind !== 'interface') continue;
      const wanted = methodsOf(contract);
      if (!wanted.size || supers.has(groupKey(contract))) continue;
      for (const [symbol, methods] of concrete) {
        if (![...wanted].every(([name, method]) => methods.has(name) && methods.get(name).params?.max === method.params?.max && (methods.get(name).returns ?? '') === (method.returns ?? ''))) continue;
        output.get(symbol.file).heritage.push({ from: symbol.id, to: contract.id, kind: 'implements', name: contract.name, line: symbol.startLine, resolution: RESOLUTION.RESOLVED, method: 'go-method-set', evidence: EVIDENCE.HEURISTIC });
      }
    }
  }

  /** Members called `name` on a type or its nearest supertype; 'external' when the search leaves the project. */
  const findMembers = (type, name, seen = new Set()) => {
    const key = groupKey(type);
    if (seen.has(key)) return null;
    seen.add(key);
    const own = members.get(key)?.get(name) ?? extensionMembers.get(`${key}\0${name}`);
    if (own) return own;
    let outside = false;
    for (const base of supers.get(key) ?? []) {
      if (base === 'external') { outside = true; continue; }
      const found = findMembers(base, name, seen);
      if (found === 'external') outside = true; else if (found) return found;
    }
    return outside ? 'external' : null;
  };
  /** What is known about a name in one scope. Facts from the cache are plain objects, so `toString` must not find Object's. */
  const typed = (scope, name) => { const names = localFacts.get(scope.file)?.env[scope.id]; return names && Object.hasOwn(names, name) ? names[name] : undefined; };
  const fieldType = (type, name, seen = new Set()) => {
    const key = groupKey(type);
    if (seen.has(key)) return undefined;
    seen.add(key);
    for (const part of groupOf(type)) { const entry = typed(part, name); if (entry) return { entry, file: part.file, owner: part }; }
    for (const base of supers.get(key) ?? []) if (base !== 'external') { const found = fieldType(base, name, seen); if (found) return found; }
    return undefined;
  };

  const instance = type => type === 'external' ? { kind: 'external' } : type ? { kind: 'instance', type } : null;
  const valueOf = (declared, file) => declared?.startsWith('[]') ? { kind: 'list', element: declared.slice(2), file } : instance(resolveType(declared, file));
  const entryValue = ([declared, value], file, owner, depth) => declared ? valueOf(declared, file) : value ? evaluate(value, file, owner, depth + 1) : null;
  const functionsNamed = (name, file) => {
    const spec = specOf(file);
    let found = functionsByName.get(name) ?? [];
    if (spec.scope === 'directory') return found.filter(symbol => dirOf(symbol.file) === dirOf(file));
    const own = found.filter(symbol => symbol.file === file);
    if (own.length) return own;
    found = found.filter(symbol => symbol.exported !== false || !spec.fileLocal || /\.(?:h|hh|hpp)$/.test(symbol.file)) // a `static` function in a header belongs to whoever includes it;
    if (spec.scope === 'package') { const visible = found.filter(symbol => pkgOf(symbol.file) === pkgOf(file) || (importsOf.get(file) ?? []).some(item => item.path === `${pkgOf(symbol.file)}.${name}` || (item.wildcard && item.path === pkgOf(symbol.file)))); return visible; }
    return found;
  };
  /** What an expression is: an instance, a type, functions, a package, or something outside the project. */
  const evaluate = (expression, file, owner, depth = 0) => {
    if (!expression || depth > 8) return null;
    const [kind, first, second] = expression;
    const types = enclosingTypes(owner);
    const spec = specOf(file);
    switch (kind) {
      case 't': if (first?.startsWith('[]')) return valueOf(first, file); // falls through
      case 'new': { const type = resolveType(first, file); return type === 'external' ? { kind: 'external' } : type ? { kind: kind === 'new' ? 'type' : 'instance', type } : null; }
      case 'this': { const extension = typed(owner, 'this'); return extension ? entryValue(extension, file, owner, depth) : types[0] ? { kind: owner.static && spec.staticSelf ? 'type' : 'instance', type: types[0] } : null; }
      case 'self': return types[0] ? { kind: 'type', type: types[0] } : null;
      case 'super': { const base = types[0] && (supers.get(groupKey(types[0])) ?? []); return !base?.length ? null : { kind: 'super', bases: base }; }
      case 'n': {
        for (let at = owner; at; at = symbols.get(at.container)) {
          if (!CALLABLES.has(at.kind) && at.kind !== 'module') continue;
          const entry = typed(at, first);
          if (entry) return entry[1]?.[0] === 'n' && entry[1][1] === first ? null : entryValue(entry, file, at, depth);
        }
        if (spec.bareMembers !== false) for (const type of types) {
          const field = fieldType(type, first);
          if (field) return entryValue(field.entry, field.file, field.owner, depth);
          const found = findMembers(type, first);
          if (found && found !== 'external') { const callable = found.filter(symbol => CALLABLES.has(symbol.kind)); if (callable.length) return { kind: 'functions', list: callable }; }
        }
        const functions = functionsNamed(first, file);
        if (functions.length) return { kind: 'functions', list: functions };
        const imported = (importsOf.get(file) ?? []).find(item => item.local === first);
        const renamed = imported && last(imported.path) !== first ? functionsNamed(last(imported.path), file) : [];
        if (renamed.length) return { kind: 'functions', list: renamed };
        if (owner.static && spec.constructorMember === first && types[0]) return { kind: 'type', type: types[0] };
        if (spec.scope === 'directory' && imported) { const dir = goDir(imported.raw); return dir ? { kind: 'package', dir } : { kind: 'external' }; }
        const type = resolveType(first, file);
        if (type && type !== 'external') return { kind: 'type', type };
        if (imported || !(functionsByName.has(first) || typesByName.has(first))) return /^[A-Z]/.test(first) || imported || !typesByName.size ? { kind: 'external' } : null;
        return null;
      }
      case 'a': {
        const target = evaluate(first, file, owner, depth + 1);
        if (!target) { const flat = flatten(expression); const type = flat && /(?:^|\.)[A-Z]\w*$/.test(flat) && typesByName.has(second) ? resolveType(flat, file) : null; return type && type !== 'external' ? { kind: 'type', type } : null; }
        if (target.kind === 'external') return target;
        if (target.kind === 'package') {
          const functions = (functionsByName.get(second) ?? []).filter(symbol => dirOf(symbol.file) === target.dir);
          if (functions.length) return { kind: 'functions', list: functions };
          const type = (typesByName.get(second) ?? []).find(symbol => dirOf(symbol.file) === target.dir);
          return type ? { kind: 'type', type } : null;
        }
        if (target.kind === 'functions') return second === 'call' ? target : null;
        if (target.kind === 'list') return ELEMENT_METHODS.test(second) ? { kind: 'element', list: target } : { kind: 'external' };
        if (target.kind === 'element') return { kind: 'external' };
        for (const type of target.kind === 'super' ? target.bases : [target.type]) {
          if (type === 'external') return { kind: 'external' };
          const found = findMembers(type, second);
          const callable = found && found !== 'external' ? found.filter(symbol => CALLABLES.has(symbol.kind)) : [];
          if (callable.length) return { kind: 'functions', list: callable };
          if (spec.constructorMember === second) return { kind: 'type', type };
          const field = fieldType(type, second);
          if (field) return entryValue(field.entry, field.file, field.owner, depth);
          const nested = found && found !== 'external' ? found.find(symbol => TYPES.has(symbol.kind)) : null;
          if (nested) return { kind: 'type', type: nested };
          if (found === 'external' || spec.openTypes) return { kind: 'external' };
        }
        return null;
      }
      case 'i': {
        const target = evaluate(first, file, owner, depth + 1);
        const list = target?.kind === 'list' ? target : target?.kind === 'instance' && target.type.element ? { element: target.type.element, file: target.type.file } : null;
        return list ? valueOf(list.element, list.file) : target?.kind === 'external' ? target : null;
      }
      case 'c': {
        const target = evaluate(first, file, owner, depth + 1);
        if (target?.kind === 'element') return valueOf(target.list.element, target.list.file);
        if (target?.kind === 'external') return target;
        if (target?.kind === 'type') return { kind: 'instance', type: target.type };
        if (target?.kind !== 'functions') return null;
        const returned = new Set(target.list.map(symbol => symbol.returns ?? null));
        const [symbol] = target.list;
        if (returned.size !== 1 || !symbol.returns) return null;
        if (['self', 'static', 'Self'].includes(symbol.returns)) return first[0] === 'a' ? evaluate(first[1], file, owner, depth + 1) : instance(enclosingTypes(symbol)[0]);
        return valueOf(symbol.returns, symbol.file);
      }
    }
    return null;
  };
  const flatten = expression => expression[0] === 'n' ? expression[1] : expression[0] === 'a' ? (inner => inner && `${inner}.${expression[2]}`)(flatten(expression[1])) : null;

  for (const [file, facts] of localFacts) {
    const out = output.get(file);
    for (const { callee, implied, ...call } of facts.calls) {
      const owner = symbols.get(call.from) ?? out.symbols[0];
      const target = evaluate(callee, file, owner);
      let result = { resolution: RESOLUTION.UNRESOLVED, method: `${id}-unknown-receiver` };
      if (target?.kind === 'external' || target?.kind === 'element') result = { resolution: RESOLUTION.EXTERNAL, method: `${id}-external` };
      else if (target?.kind === 'functions' || target?.kind === 'type') {
        let list = target.kind === 'functions' ? target.list : [];
        if (target.kind === 'type') { const own = [...(members.get(groupKey(target.type))?.values() ?? [])].flat().filter(symbol => symbol.kind === 'constructor'); list = own.length ? own : [target.type]; }
        const fits = call.spread ? list : list.filter(symbol => !symbol.params || (call.argCount >= symbol.params.min && (symbol.params.max === null || call.argCount <= symbol.params.max)));
        const chosen = fits.length ? fits : list;
        result = chosen.length === 1 ? { to: chosen[0].id, resolution: RESOLUTION.RESOLVED, method: `${id}-declared-type` }
          : { candidates: chosen.slice(0, 8).map(symbol => symbol.id), resolution: RESOLUTION.AMBIGUOUS, method: `${id}-overload` };
        if (target.kind === 'type') call.construct = true;
      } else if (implied) continue; // a bare Ruby word that names no method is a variable
      if (implied && !result.to) continue;
      out.calls.push({ ...call, ...result, evidence: EVIDENCE.HEURISTIC });
    }
    const spec = specOf(file);
    for (const item of facts.imports) {
      const record = { ...item, external: null };
      const dir = spec.scope === 'directory' ? goDir(item.specifier) : null;
      const relative = spec.include ? resolveInclude(item.specifier, file, localFacts, spec) : null;
      const type = !dir && !relative && !spec.include && item.names[0].imported !== '*' ? resolveType(item.specifier.replace(/\\|::/g, '.').replace(/^\./, ''), file) : null;
      const targets = dir ? [...localFacts.keys()].filter(other => dirOf(other) === dir && !/_test\.go$/.test(other)) : relative ? [relative] : type && type !== 'external' ? [type.file] : [];
      if (!targets.length) out.imports.push({ ...record, external: item.specifier, resolution: RESOLUTION.EXTERNAL });
      else for (const resolvedFile of targets) out.imports.push({ ...record, resolvedFile, resolution: RESOLUTION.RESOLVED });
    }
  }
  return output;
}

function resolveInclude(specifier, file, files, spec) {
  const names = spec.include(specifier);
  for (const name of names) {
    const near = path.posix.join(path.posix.dirname(file), name);
    if (files.has(near)) return near;
  }
  for (const name of names) { const found = [...files.keys()].filter(other => other === name || other.endsWith(`/${name}`)); if (found.length === 1) return found[0]; }
  return null;
}

/** @param {{ id: string, languages: Record<string, { grammar: string, spec: object, extensions: string[] }> }} options */
export function createTypedAdapter({ id, version, languages, limitations = [] }) {
  const parsers = new Map();
  const languageOfFile = file => Object.keys(languages).find(name => languages[name].extensions.some(extension => file.toLowerCase().endsWith(extension)));
  const specOf = file => languages[languageOfFile(file)].spec;
  return {
    id, version, languages: Object.keys(languages), extensions: Object.values(languages).flatMap(item => item.extensions),
    capabilities: {
      symbols: LEVEL.SYNTACTIC, imports: LEVEL.SYNTACTIC, 'call-sites': LEVEL.SYNTACTIC, 'call-resolution': LEVEL.HEURISTIC, references: LEVEL.HEURISTIC,
      'type-hierarchy': LEVEL.HEURISTIC, 'dynamic-dispatch': LEVEL.HEURISTIC, 'type-resolution': LEVEL.HEURISTIC, 'data-flow': LEVEL.NONE, 'control-flow': LEVEL.NONE
    },
    limitations: ['Types come from declarations, constructor calls and declared return types; generics, element types of collections, reflection and dependency-injection by name are not followed.', ...limitations],
    async available() {
      try { for (const [name, item] of Object.entries(languages)) parsers.set(name, await loadGrammar('tree-sitter-wasms', `tree-sitter-${item.grammar}.wasm`)); return { ok: true }; }
      catch (error) { return { ok: false, reason: `Tree-sitter grammar unavailable (optional dependencies web-tree-sitter and tree-sitter-wasms): ${error.message}` }; }
    },
    extractFile(filePath, content) {
      const language = languageOfFile(filePath);
      if (!parsers.has(language)) throw new Error(`${id} adapter used before available()`);
      return extract(filePath, content, language, languages[language].spec, parsers.get(language), this);
    },
    resolveAll: (localFacts, context) => resolveAll(localFacts, context, specOf, id)
  };
}
