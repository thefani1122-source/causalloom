/**
 * Lightweight type inference for the Python adapter.
 *
 * Two halves:
 *   scope collection (one file, Tree-sitter): which names each function binds,
 *     and from what — parameters with annotations, assignments, `with … as`,
 *     loops, local imports. Expressions are stored in a small serializable form
 *     so facts can be cached:
 *         ['n', name]            a name
 *         ['a', object, attr]    object.attr
 *         ['c', callee]          callee(…), also `await callee(…)`
 *         ['s', object]          object[…]
 *         ['|', a, b]            a or b / a if … else b
 *         ['t', a, b, …]         a tuple
 *         ['x', object]          next(object)
 *         ['e', callee, object]  list(object), sorted(object), …
 *   evaluation (whole project): what a stored expression refers to: a function,
 *     a class, an instance of a class, a module, or something external.
 *
 * It follows annotations, constructor calls, declared or evident return types,
 * attributes assigned on `self`, and context managers. When bindings of a name
 * disagree, or anything is unknown, the answer is "unknown": nothing is
 * guessed. Annotations are trusted as written, so results stay heuristic.
 */
import { namedChildren } from './treesitter.mjs';

const MAX_EXPRESSION_DEPTH = 8;
/** Built-ins that hand on the elements of their argument. */
const SAME_ELEMENTS = /^(?:list|sorted|reversed|set|frozenset|tuple|iter)$/;
const OPERATORS = { '+': '__add__', '-': '__sub__', '*': '__mul__', '/': '__truediv__', '//': '__floordiv__', '%': '__mod__', '|': '__or__', '&': '__and__', '^': '__xor__', '@': '__matmul__' };

export function expressionOf(node, depth = 0) {
  if (!node || depth > MAX_EXPRESSION_DEPTH) return null;
  switch (node.type) {
    case 'identifier': return ['n', node.text];
    case 'attribute': {
      const object = expressionOf(node.childForFieldName('object'), depth + 1);
      return object && ['a', object, node.childForFieldName('attribute')?.text];
    }
    case 'call': {
      const callee = expressionOf(node.childForFieldName('function'), depth + 1);
      const args = node.childForFieldName('arguments');
      if (callee?.[0] === 'n' && SAME_ELEMENTS.test(callee[1]) && args?.namedChildCount) { const first = expressionOf(namedChildren(args)[0], depth + 1); return first ? ['e', callee, first] : callee && ['c', callee]; }
      if (callee?.[0] === 'n' && callee[1] === 'next' && args?.namedChildCount) return ['x', expressionOf(namedChildren(args)[0], depth + 1)];
      return callee && ['c', callee];
    }
    case 'subscript': {
      const object = expressionOf(node.childForFieldName('value'), depth + 1);
      return object && ['s', object];
    }
    case 'await': case 'parenthesized_expression': return expressionOf(namedChildren(node)[0], depth + 1);
    case 'binary_operator': {
      const left = expressionOf(node.childForFieldName('left'), depth + 1);
      const method = OPERATORS[node.childForFieldName('operator')?.text];
      return left && method ? ['c', ['a', left, method]] : null;
    }
    case 'tuple': case 'expression_list': {
      const items = namedChildren(node);
      return items.length > 1 && items.length <= 8 && !items.some(item => item.type === 'list_splat') ? ['t', ...items.map(item => expressionOf(item, depth + 1))] : null;
    }
    case 'boolean_operator': {
      const left = expressionOf(node.childForFieldName('left'), depth + 1);
      const right = expressionOf(node.childForFieldName('right'), depth + 1);
      return left && right ? ['|', left, right] : null;
    }
    case 'conditional_expression': {
      const parts = namedChildren(node);
      const left = expressionOf(parts[0], depth + 1);
      const right = expressionOf(parts[2], depth + 1);
      return left && right ? ['|', left, right] : null;
    }
    default: return null;
  }
}

export const rootName = expression => { let current = expression; while (current && current[0] !== 'n') current = current.slice(1).find(Array.isArray); return current?.[1] ?? null; };

const isNone = node => node?.type === 'none';

/** Names bound by an assignment target; only plain names carry a type. */
function targetNames(node, out = []) {
  if (!node) return out;
  if (node.type === 'identifier') out.push(node.text);
  else if (['pattern_list', 'tuple_pattern', 'list_pattern', 'list_splat_pattern', 'tuple', 'list', 'parenthesized_expression'].includes(node.type)) for (const child of namedChildren(node)) targetNames(child, out);
  return out;
}

/**
 * Collects bindings while the adapter walks the tree. `scopeFor(node)` gives the
 * innermost function symbol around a node, or null at module or class level.
 */
export class ScopeCollector {
  constructor() {
    this.functions = {}; // function symbol id -> { params, names, globals, rets, returns }
    this.classes = {};   // class symbol id -> { attr: [{ scope, ann | expr | … }] }
    this.module = {};    // module-level name -> [binding]
  }

  functionScope(id) { return this.functions[id] ??= { params: {}, names: {}, globals: [], rets: [] }; }

  declareFunction(id, node) {
    const scope = this.functionScope(id);
    if (node.parent?.type === 'decorated_definition') scope.decorators = namedChildren(node.parent).filter(child => child.type === 'decorator').map(child => expressionOf(namedChildren(child)[0]));
    const returns = node.childForFieldName('return_type')?.text;
    if (returns) scope.returns = returns;
    const parameters = node.childForFieldName('parameters');
    let first = true;
    for (const child of parameters ? namedChildren(parameters) : []) {
      let name = null;
      let annotation = null;
      if (child.type === 'identifier') name = child.text;
      else if (child.type === 'typed_parameter') {
        const inner = namedChildren(child)[0];
        name = inner?.type === 'identifier' ? inner.text : inner ? namedChildren(inner)[0]?.text : null;
        annotation = inner?.type === 'identifier' ? child.childForFieldName('type')?.text ?? null : null;
      } else if (child.type === 'default_parameter' || child.type === 'typed_default_parameter') {
        name = child.childForFieldName('name')?.text ?? null;
        annotation = child.childForFieldName('type')?.text ?? null;
      } else if (child.type === 'list_splat_pattern' || child.type === 'dictionary_splat_pattern') name = namedChildren(child)[0]?.text ?? null;
      if (!name) continue;
      scope.params[name] = annotation;
      if (first) scope.first = name;
      first = false;
    }
  }

  #bind(scopeId, classId, name, binding) {
    // Class-level names are attributes of the class, not names its methods can see.
    const table = scopeId ? this.functionScope(scopeId).names : classId ? (this.classes[classId] ??= {}) : this.module;
    if (!Object.hasOwn(table, name)) table[name] = [];
    if (table[name].length < 6) table[name].push(binding);
    else table[name][5] = {}; // too many different bindings: unknown
  }

  /** @param {{ scopeId: string|null, classId: string|null, selfClass: string|null, selfName: string|null }} where */
  visit(node, { scopeId, classId, selfClass, selfName }) {
    const bind = (target, binding) => {
      if (target?.type === 'identifier') this.#bind(scopeId, classId, target.text, binding);
      else if (target?.type === 'attribute') {
        // self.x = …: an attribute of the enclosing class, evaluated where it is assigned.
        const object = target.childForFieldName('object');
        if (selfClass && object?.type === 'identifier' && object.text === selfName) {
          const attrs = this.classes[selfClass] ??= {};
          const name = target.childForFieldName('attribute')?.text;
          if (!Object.hasOwn(attrs, name)) attrs[name] = [];
          if (attrs[name].length < 6) attrs[name].push({ ...binding, scope: scopeId });
          else attrs[name][5] = {};
        }
      } else {
        // a, b = value: each name is one element, when the value turns out to be a fixed-size tuple.
        const source = binding.expr ? 'expr' : binding.iter ? 'iter' : binding.with ? 'with' : null;
        const items = ['pattern_list', 'tuple_pattern', 'tuple'].includes(target?.type) ? namedChildren(target) : [];
        const splat = items.findIndex(item => item.type === 'list_splat_pattern');
        items.forEach((item, index) => { if (item.type === 'identifier') this.#bind(scopeId, classId, item.text, source && (splat < 0 || index < splat) ? { ...binding, index } : {}); });
        for (const name of targetNames(target)) if (!items.some(item => item.type === 'identifier' && item.text === name)) this.#bind(scopeId, classId, name, {});
      }
    };
    const valueBinding = value => { const expr = expressionOf(value); return expr ? { expr } : {}; };
    switch (node.type) {
      case 'assignment': {
        const annotation = node.childForFieldName('type')?.text;
        const right = node.childForFieldName('right');
        if (annotation) bind(node.childForFieldName('left'), { ann: annotation });
        else {
          let value = right; // a = b = value
          while (value?.type === 'assignment') value = value.childForFieldName('right');
          bind(node.childForFieldName('left'), isNone(value) ? { none: true } : valueBinding(value));
        }
        return;
      }
      case 'augmented_assignment': bind(node.childForFieldName('left'), {}); return;
      case 'named_expression': bind(node.childForFieldName('name'), valueBinding(node.childForFieldName('value'))); return;
      case 'for_statement': case 'for_in_clause': {
        const expr = expressionOf(node.childForFieldName('right'));
        bind(node.childForFieldName('left'), expr ? { iter: expr } : {});
        return;
      }
      case 'as_pattern': {
        const [value] = namedChildren(node);
        const alias = node.childForFieldName('alias');
        const target = alias ? namedChildren(alias)[0] ?? alias : null;
        const inWith = node.parent?.type === 'with_item';
        const expr = expressionOf(value);
        const name = target?.type === 'identifier' ? target : target?.type === 'as_pattern_target' ? namedChildren(target)[0] : target;
        if (name) bind(name, expr ? (inWith ? { with: expr } : { ann: value.text }) : {});
        return;
      }
      case 'global_statement': case 'nonlocal_statement':
        if (scopeId) this.functionScope(scopeId).globals.push(...namedChildren(node).map(child => child.text));
        return;
      case 'yield': {
        // What `yield value` hands out: the value of a @contextmanager or a pytest fixture.
        if (!scopeId) return;
        const value = namedChildren(node)[0];
        const scope = this.functionScope(scopeId);
        if (value && !isNone(value) && (scope.yields ??= []).length < 6) scope.yields.push(expressionOf(value));
        return;
      }
      case 'return_statement': {
        if (!scopeId) return;
        const scope = this.functionScope(scopeId);
        const value = namedChildren(node)[0];
        if (!value || isNone(value) || scope.rets.length >= 6) return;
        scope.rets.push(expressionOf(value));
        return;
      }
    }
  }

  bindImport(scopeId, name, binding) { if (scopeId) this.#bind(scopeId, null, name, { import: binding }); }

  toJSON() { return { functions: this.functions, classes: this.classes, module: this.module }; }
}

/** Split `A[B, C] | D` style text at the top level. */
function splitTop(text, separator) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if ('[('.includes(text[i])) depth++;
    else if ('])'.includes(text[i])) depth--;
    else if (depth === 0 && text[i] === separator) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts.map(part => part.trim()).filter(Boolean);
}

const ITERABLES = /^(?:list|List|set|Set|frozenset|FrozenSet|tuple|Tuple|Sequence|MutableSequence|Iterable|Iterator|AsyncIterator|AsyncIterable|Generator|AsyncGenerator|Collection|deque|Deque)$/;

const MAPPINGS = /^(?:dict|Dict|Mapping|MutableMapping|defaultdict|DefaultDict|OrderedDict|WeakValueDictionary)$/;
const MAP_RESULTS = { get: 'value', pop: 'value', setdefault: 'value', values: 'values', keys: 'keys', items: 'items', copy: 'self' };

/** Annotation text → { name } instance | { meta } class object | { iter } | null when it names several types. */
export function parseAnnotation(text) {
  let value = String(text ?? '').trim().replace(/^['"]|['"]$/g, '').trim();
  if (!value || value === 'None') return null;
  const union = splitTop(value, '|').filter(part => part !== 'None');
  if (union.length !== 1) return null;
  value = union[0].replace(/^['"]|['"]$/g, '');
  const generic = /^([\w.]+)\s*\[([\s\S]*)\]$/.exec(value);
  if (!generic) return /^[\w.]+$/.test(value) ? { name: value } : null;
  const head = generic[1].split('.').at(-1);
  const args = splitTop(generic[2], ',');
  if (head === 'Optional') return parseAnnotation(args[0]);
  if (head === 'Union') { const rest = args.filter(arg => arg !== 'None'); return rest.length === 1 ? parseAnnotation(rest[0]) : null; }
  if (['Annotated', 'Final', 'ClassVar', 'Required', 'NotRequired', 'Awaitable'].includes(head)) return parseAnnotation(args[0]);
  if (head === 'Coroutine') return parseAnnotation(args.at(-1));
  if (head === 'type' || head === 'Type') { const inner = parseAnnotation(args[0]); return inner?.name ? { meta: inner.name } : null; }
  if (head === 'Callable') return { callable: args.at(-1) };
  if (MAPPINGS.test(head)) return args.length === 2 ? { map: args } : null;
  if (ITERABLES.test(head)) {
    if (/^tuple$/i.test(head) && args.length > 1 && args[1] !== '...') return { tuple: args };
    return { iter: args[0] };
  }
  return { name: generic[1] }; // Generic[T] class of the project
}

/** Stands for the value being worked out, while it is being worked out. */
const CYCLE = { kind: 'cycle' };
const sameValue = (a, b) => !!a && !!b && a.kind === b.kind && a.id === b.id && ('id' in a || a === b || (a.of !== undefined && String(a.of) === String(b.of)));

/** A memo whose entries can be kept or dropped together. */
class Layer extends Map {
  constructor(outer) { super(); this.outer = outer; }
  has(key) { return super.has(key) || this.outer.has(key); }
  get(key) { return super.has(key) ? super.get(key) : this.outer.get(key); }
  commit() { for (const [key, value] of this) this.outer.set(key, value); }
}

/**
 * Evaluates stored expressions against the whole project.
 * Values: { kind: 'class', id } the class object; { kind: 'instance', id }; { kind: 'function', id, self };
 *         { kind: 'module', file }; { kind: 'external' }; { kind: 'iter', of }; { kind: 'super', id }; null unknown;
 *         { kind: 'tuple', of }; { kind: 'map', of }; { kind: 'callable', of }; { kind: 'builtin', … } a method of a built-in container.
 */
export class TypeEvaluator {
  constructor({ scopesOf, symbolsById, membersOf, findMember, classBases, lookupModuleName, exportOf, resolveSubmodule, bindingOfImport, fixture = () => null }) {
    Object.assign(this, { scopesOf, symbolsById, membersOf, findMember, classBases, lookupModuleName, exportOf, resolveSubmodule, bindingOfImport, fixture });
    this.memo = new Map();
    this.active = new Set();
    this.pending = new Map();
    this.depth = 0;
  }

  reset() { this.memo = new Map(); }

  #guard(key, compute) {
    if (this.memo.has(key)) return this.memo.get(key);
    if (this.active.has(key) || this.active.size > 60) return null;
    this.active.add(key);
    let value = null;
    try { value = compute(); } finally { this.active.delete(key); }
    this.memo.set(key, value);
    return value;
  }

  /**
   * Like #guard, for values that may be defined through themselves
   * (`node = node.next()`). The first pass leaves the circular parts out; the
   * second assumes the type that gave and keeps it only when every binding,
   * circular ones included, agrees.
   */
  #settle(key, compute) {
    if (this.memo.has(key)) return this.memo.get(key);
    const open = this.pending.get(key);
    if (open) { open.hit = true; return open.value; }
    if (this.pending.size >= 4) return null;
    const entry = { value: CYCLE, hit: false };
    const outer = this.memo;
    const pass = () => { this.memo = new Layer(outer); try { return compute(); } finally { layer = this.memo; this.memo = outer; } };
    let layer;
    let value;
    this.pending.set(key, entry);
    try {
      value = pass();
      if (value === CYCLE && this.pending.size > 1) return CYCLE; // depends only on a value further out
      if (value === CYCLE) value = null;
      if (entry.hit && value) {
        entry.value = value;
        const again = pass();
        if (!sameValue(again, value)) value = null;
      }
    } finally { this.pending.delete(key); }
    if (value || !entry.hit) layer.commit();
    this.memo.set(key, value ?? null);
    return value ?? null;
  }

  enclosingClass(symbol) {
    for (let current = symbol; current; current = this.symbolsById.get(current.container)) if (current.kind === 'class') return current;
    return null;
  }

  /** How a name is bound around `symbol`: in a function scope, or null when it reaches the module level. */
  localBinding(name, symbol) {
    for (let scope = symbol; scope && scope.kind !== 'module'; scope = this.symbolsById.get(scope.container)) {
      if (scope.kind === 'class') continue;
      const info = this.scopesOf(scope.file)?.functions[scope.id];
      if (!info) continue;
      if (info.globals.includes(name)) return null;
      const nested = this.membersOf.get(scope.id)?.get(name);
      if (nested) return { nested, scope };
      if (Object.hasOwn(info.params, name)) return { param: true, annotation: info.params[name], info, scope, bindings: info.names[name] };
      if (Object.hasOwn(info.names, name)) return { bindings: info.names[name], scope };
    }
    return null;
  }

  fromBinding(binding) {
    if (!binding) return null;
    if (binding.kind === 'symbol') return this.fromSymbol(binding.symbol);
    if (binding.kind === 'module') return { kind: 'module', file: binding.file };
    if (binding.kind === 'external') return { kind: 'external', module: binding.module };
    return null;
  }

  fromSymbol(symbol, self = null) {
    if (symbol.kind === 'class') return { kind: 'class', id: symbol.id };
    if (symbol.kind === 'getter') return this.returnType(symbol, self);
    if (['function', 'method', 'constructor'].includes(symbol.kind)) return (symbol.kind !== 'constructor' && this.decorated(symbol)) || { kind: 'function', id: symbol.id, self };
    if (symbol.kind === 'variable') return this.#guard(`v:${symbol.id}`, () => this.union(this.scopesOf(symbol.file)?.module[symbol.name], symbol.file, null));
    if (symbol.kind === 'field') return this.attribute(symbol.container, symbol.name);
    return null;
  }

  /**
   * What a decorator turns a function into, when that is declared to be an
   * object of the project (`@group() def cli()` makes cli a Group). Null when
   * the result is still the function or is not known.
   */
  decorated(symbol) {
    const decorators = this.scopesOf(symbol.file)?.functions[symbol.id]?.decorators;
    if (!decorators?.length || this.decoratorDepth > 3) return null;
    return this.#guard(`d:${symbol.id}`, () => {
      this.decoratorDepth = (this.decoratorDepth ?? 0) + 1;
      try {
        const around = this.symbolsById.get(symbol.container);
        const outer = this.evaluate(decorators[0], symbol.file, around?.kind === 'module' ? null : around);
        let options = outer?.kind === 'function' ? this.returnOptions(outer) : outer ? [outer] : [];
        // `@group()` was already called once: what is left is a callable that takes the function.
        if (decorators[0]?.[0] === 'c') { const callee = this.evaluate(decorators[0][1], symbol.file, around?.kind === 'module' ? null : around); options = callee?.kind === 'function' ? this.returnOptions(callee) : []; options = options.filter(item => item?.kind === 'callable'); if (!options.length) return null; }
        const results = options.flatMap(item => item?.kind === 'callable' ? splitTop(item.of, '|').map(part => this.annotation(part, item.file, item.scope, item.self)) : [item]).filter(item => item?.kind === 'instance');
        const ids = new Set(results.map(item => item.id));
        return ids.size === 1 ? { kind: 'instance', id: results[0].id } : null;
      } finally { this.decoratorDepth--; }
    });
  }

  /** Every alternative of a declared return type. */
  returnOptions(value) {
    const symbol = this.symbolsById.get(value.id);
    const returns = this.scopesOf(symbol.file)?.functions[symbol.id]?.returns;
    return returns ? splitTop(returns.replace(/^['"]|['"]$/g, ''), '|').map(part => this.annotation(part, symbol.file, symbol, value.self)) : [];
  }

  /** One value when every informative binding agrees; otherwise unknown. */
  union(bindings, file, scope) {
    let result = null;
    let circular = false;
    // A declared type wins over anything assigned.
    for (const binding of [...(bindings ?? [])].sort((a, b) => Number(!!b.ann) - Number(!!a.ann))) {
      if (binding.none) continue;
      const value = this.fromStored(binding, file, binding.scope ? this.symbolsById.get(binding.scope) : scope);
      if (!value) return null;
      if (value === CYCLE) { circular = true; continue; }
      if (binding.ann) return value;
      if (result && (result.kind !== value.kind || result.id !== value.id)) return null;
      result = value;
    }
    return result ?? (circular ? CYCLE : null);
  }

  fromStored({ index, ...binding }, file, scope) {
    return index === undefined ? this.fromWhole(binding, file, scope) : this.element(this.fromWhole(binding, file, scope), index);
  }

  /** Element `index` of a fixed-size tuple. */
  element(value, index) {
    if (value?.kind === 'tuple') return value.values ? value.values[index] ?? null : this.annotation(value.of[index], value.file, value.scope, value.self);
    return value?.kind === 'external' || value === CYCLE ? value : null;
  }

  fromWhole(binding, file, scope) {
    if (binding.ann) return this.annotation(binding.ann, file, scope);
    if (binding.import) return this.fromBinding(this.bindingOfImport(binding.import, file));
    if (binding.expr) return this.evaluate(binding.expr, file, scope);
    if (binding.iter) { const value = this.evaluate(binding.iter, file, scope); return value?.kind === 'iter' ? this.annotation(value.of, value.file, value.scope, value.self) : value?.kind === 'map' ? this.annotation(value.of[0], value.file, value.scope, value.self) : value?.kind === 'external' || value === CYCLE ? value : null; }
    if (binding.with) return this.entered(this.evaluate(binding.with, file, scope));
    return null;
  }

  /** `with value as x`: what x is. */
  entered(value) {
    if (value?.kind === 'iter') return this.annotation(value.of, value.file, value.scope, value.self); // @contextmanager
    if (value?.kind === 'external' || value === CYCLE) return value;
    if (value?.kind !== 'instance') return null;
    const cls = this.symbolsById.get(value.id);
    const enter = this.findMember(cls, '__enter__') ?? this.findMember(cls, '__aenter__');
    return enter ? this.returnType(enter, value) : null;
  }

  annotation(text, file, scope, self = null) {
    const parsed = parseAnnotation(text);
    if (!parsed) return null;
    if (parsed.iter) return { kind: 'iter', of: parsed.iter, file, scope, self };
    for (const kind of ['tuple', 'map', 'callable']) if (parsed[kind]) return { kind, of: parsed[kind], file, scope, self };
    const dotted = parsed.name ?? parsed.meta;
    if (/(?:^|\.)Self$/.test(dotted)) {
      const cls = self?.id ?? this.enclosingClass(scope)?.id;
      return cls ? { kind: 'instance', id: cls } : null;
    }
    const expression = dotted.split('.').slice(1).reduce((object, attr) => ['a', object, attr], ['n', dotted.split('.')[0]]);
    // An annotation inside a class can name the class's own nested classes, never a method.
    const value = this.evaluate(expression, file, scope?.kind === 'class' ? null : scope);
    if (value?.kind === 'external') return value;
    if (value?.kind !== 'class') return null;
    return parsed.meta ? value : { kind: 'instance', id: value.id };
  }

  /** The value a pytest fixture provides to a test that names it as a parameter. */
  fixtureValue(symbol) {
    return this.#guard(`f:${symbol.id}`, () => {
      const info = this.scopesOf(symbol.file)?.functions[symbol.id];
      if (info?.yields?.length) return this.union(info.yields.map(expr => (expr ? { expr } : {})), symbol.file, symbol);
      const value = this.returnType(symbol);
      return value?.kind === 'iter' ? this.annotation(value.of, value.file, value.scope) : value;
    });
  }

  returnType(symbol, self = null) {
    return this.#guard(`r:${symbol.id}:${self?.id ?? ''}`, () => {
      const info = this.scopesOf(symbol.file)?.functions[symbol.id];
      if (!info) return null;
      // def f(self: T) -> T: whatever it is called on.
      if (info.returns && self && info.params[info.first] === info.returns) return self;
      if (info.returns) return this.annotation(info.returns, symbol.file, symbol, self);
      if (!info.rets.length) return null;
      let result = null;
      let circular = false;
      for (const expression of info.rets) {
        const value = expression && expression[0] === 'n' && expression[1] === info.first && self ? self : this.evaluate(expression, symbol.file, symbol);
        if (value === CYCLE) { circular = true; continue; }
        if (!value || value.kind === 'function' || (result && (result.kind !== value.kind || result.id !== value.id))) return null;
        result = value;
      }
      return result ?? (circular ? CYCLE : null);
    });
  }

  /** Type of an attribute that is not a method: declared on the class or assigned on self, along the bases. */
  attribute(classId, name) {
    return this.#settle(`a:${classId}:${name}`, () => {
      const seen = new Set();
      const queue = [classId];
      while (queue.length) {
        const id = queue.shift();
        if (seen.has(id)) continue;
        seen.add(id);
        const symbol = this.symbolsById.get(id);
        const table = this.scopesOf(symbol?.file)?.classes[id];
        if (table && Object.hasOwn(table, name)) return this.union(table[name], symbol.file, null);
        queue.push(...this.classBases(id).map(base => base.id));
      }
      return null;
    });
  }

  /** The member symbol that `object.attr` names, without running a property. */
  memberSymbol(object, attr) {
    if (object?.kind === 'module') { const exported = this.exportOf(object.file, attr); return exported?.kind === 'symbol' ? exported.symbol : null; }
    if (object?.kind === 'super') { for (const base of this.classBases(object.id)) { const found = this.findMember(base, attr); if (found) return found; } return null; }
    if (object?.kind === 'instance' || object?.kind === 'class') return this.findMember(this.symbolsById.get(object.id), attr);
    return null;
  }

  evaluate(expression, file, scope) {
    if (!expression) return null;
    // Expressions are finite; a cycle always runs through a name, an attribute or a return type, which stop it.
    const key = `e:${file}:${scope?.id ?? ''}:${JSON.stringify(expression)}`;
    if (this.memo.has(key)) return this.memo.get(key);
    if (this.depth > 120) return null;
    this.depth++;
    try { const value = this.#compute(expression, file, scope); this.memo.set(key, value ?? null); return value ?? null; }
    finally { this.depth--; }
  }

  #compute(expression, file, scope) {
    const [tag, first, attr] = expression;
    if (tag === 'n') return this.name(first, file, scope);
    if (tag === '|') return this.union([{ expr: first }, { expr: attr }], file, scope);
    if (tag === 'a') {
      const object = this.evaluate(first, file, scope);
      if (!object) return null;
      if (object.kind === 'external' || object === CYCLE) return object;
      if (['iter', 'map', 'tuple'].includes(object.kind)) return { kind: 'builtin', container: object, attr };
      if (object.kind === 'module') return this.fromBinding(this.exportOf(object.file, attr) ?? this.resolveSubmodule(object.file, attr));
      const member = this.memberSymbol(object, attr);
      const self = object.kind === 'instance' || object.kind === 'class' ? { kind: 'instance', id: object.id } : null;
      if (member && member.kind !== 'field') return this.fromSymbol(member, self);
      return object.kind === 'instance' || object.kind === 'class' ? this.attribute(object.id, attr) : null;
    }
    if (tag === 'c') {
      if (first[0] === 'n' && first[1] === 'super') { const cls = this.enclosingClass(scope); return cls ? { kind: 'super', id: cls.id } : null; }
      const callee = this.evaluate(first, file, scope);
      if (callee?.kind === 'class') return { kind: 'instance', id: callee.id, exact: true };
      if (callee?.kind === 'function') return this.returnType(this.symbolsById.get(callee.id), callee.self);
      if (callee?.kind === 'instance') { const call = this.findMember(this.symbolsById.get(callee.id), '__call__'); return call ? this.returnType(call, callee) : null; }
      if (callee?.kind === 'callable') return this.annotation(callee.of, callee.file, callee.scope, callee.self);
      if (callee?.kind === 'builtin') return this.builtinResult(callee);
      return callee?.kind === 'external' || callee === CYCLE ? callee : null;
    }
    if (tag === 'e') {
      if (this.name(first[1], file, scope)?.kind !== 'external') return this.evaluate(['c', first], file, scope);
      const object = this.evaluate(attr, file, scope);
      return object?.kind === 'map' ? { kind: 'iter', of: object.of[0], file: object.file, scope: object.scope, self: object.self } : object?.kind === 'iter' || object === CYCLE ? object : null;
    }
    if (tag === 'x') {
      if (this.name('next', file, scope)?.kind !== 'external') return null;
      const object = this.evaluate(first, file, scope);
      if (object?.kind === 'iter') return this.annotation(object.of, object.file, object.scope, object.self);
      const step = object?.kind === 'instance' ? this.findMember(this.symbolsById.get(object.id), '__next__') : null;
      return step ? this.returnType(step, object) : object === CYCLE ? object : null;
    }
    if (tag === 't') return { kind: 'tuple', values: expression.slice(1).map(item => this.evaluate(item, file, scope)) };
    if (tag === 's') {
      const object = this.evaluate(first, file, scope);
      if (object?.kind === 'map') return this.annotation(object.of[1], object.file, object.scope, object.self);
      return object?.kind === 'iter' ? this.annotation(object.of, object.file, object.scope, object.self) : object?.kind === 'external' || object === CYCLE ? object : null;
    }
    return null;
  }

  /** What a method of a dict or list returns, as far as its element type says. */
  builtinResult({ container, attr }) {
    const { file, scope, self } = container;
    if (container.kind === 'iter') return attr === 'pop' || attr === 'popleft' ? this.annotation(container.of, file, scope, self) : attr === 'copy' ? container : null;
    if (container.kind !== 'map') return null;
    const [key, value] = container.of;
    switch (Object.hasOwn(MAP_RESULTS, attr) ? MAP_RESULTS[attr] : null) {
      case 'value': return this.annotation(value, file, scope, self);
      case 'values': return { kind: 'iter', of: value, file, scope, self };
      case 'keys': return { kind: 'iter', of: key, file, scope, self };
      case 'items': return { kind: 'iter', of: `tuple[${key}, ${value}]`, file, scope, self };
      case 'self': return container;
      default: return null;
    }
  }

  name(name, file, scope) {
    const local = this.localBinding(name, scope);
    if (!local) return this.fromBinding(this.lookupModuleName(file, name));
    if (local.nested) return this.fromSymbol(local.nested);
    if (local.param) {
      if (local.annotation) return this.annotation(local.annotation, file, local.scope);
      const owner = this.symbolsById.get(local.scope.container);
      if (owner?.kind === 'class' && local.info.first === name && !local.scope.static) {
        const classMethod = local.scope.name === '__new__' || (local.scope.decorators ?? []).some(decorator => decorator.name === 'classmethod');
        return { kind: classMethod ? 'class' : 'instance', id: owner.id };
      }
      const provider = this.fixture(name, file);
      return provider && provider.id !== local.scope.id ? this.fixtureValue(provider) : null;
    }
    return this.#settle(`n:${local.scope.id}:${name}`, () => this.union(local.bindings, file, local.scope));
  }
}
