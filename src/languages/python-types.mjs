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
      return callee && ['c', callee];
    }
    case 'subscript': {
      const object = expressionOf(node.childForFieldName('value'), depth + 1);
      return object && ['s', object];
    }
    case 'await': case 'parenthesized_expression': return expressionOf(namedChildren(node)[0], depth + 1);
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

export const rootName = expression => { let current = expression; while (current && current[0] !== 'n') current = current[1]; return current?.[1] ?? null; };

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
      } else for (const name of targetNames(target)) this.#bind(scopeId, classId, name, {});
    };
    const valueBinding = value => { const expr = expressionOf(value); return expr ? { expr } : {}; };
    switch (node.type) {
      case 'assignment': {
        const annotation = node.childForFieldName('type')?.text;
        const right = node.childForFieldName('right');
        if (annotation) bind(node.childForFieldName('left'), { ann: annotation });
        else if (right?.type === 'assignment') bind(node.childForFieldName('left'), {}); // a = b = value
        else bind(node.childForFieldName('left'), isNone(right) ? { none: true } : valueBinding(right));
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
  if (ITERABLES.test(head)) {
    if (/^tuple$/i.test(head) && args.length > 1 && args[1] !== '...') return null;
    return { iter: args[0] };
  }
  return { name: generic[1] }; // Generic[T] class of the project
}

/**
 * Evaluates stored expressions against the whole project.
 * Values: { kind: 'class', id } the class object; { kind: 'instance', id }; { kind: 'function', id, self };
 *         { kind: 'module', file }; { kind: 'external' }; { kind: 'iter', of }; { kind: 'super', id }; null unknown.
 */
export class TypeEvaluator {
  constructor({ scopesOf, symbolsById, membersOf, findMember, classBases, lookupModuleName, exportOf, resolveSubmodule, bindingOfImport, fixture = () => null }) {
    Object.assign(this, { scopesOf, symbolsById, membersOf, findMember, classBases, lookupModuleName, exportOf, resolveSubmodule, bindingOfImport, fixture });
    this.memo = new Map();
    this.active = new Set();
  }

  reset() { this.memo.clear(); }

  #guard(key, compute) {
    if (this.memo.has(key)) return this.memo.get(key);
    if (this.active.has(key) || this.active.size > 60) return null;
    this.active.add(key);
    let value = null;
    try { value = compute(); } finally { this.active.delete(key); }
    this.memo.set(key, value);
    return value;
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
    if (binding.kind === 'external') return { kind: 'external' };
    return null;
  }

  fromSymbol(symbol, self = null) {
    if (symbol.kind === 'class') return { kind: 'class', id: symbol.id };
    if (symbol.kind === 'getter') return this.returnType(symbol, self);
    if (['function', 'method', 'constructor'].includes(symbol.kind)) return { kind: 'function', id: symbol.id, self };
    if (symbol.kind === 'variable') return this.#guard(`v:${symbol.id}`, () => this.union(this.scopesOf(symbol.file)?.module[symbol.name], symbol.file, null));
    if (symbol.kind === 'field') return this.attribute(symbol.container, symbol.name);
    return null;
  }

  /** One value when every informative binding agrees; otherwise unknown. */
  union(bindings, file, scope) {
    let result = null;
    for (const binding of bindings ?? []) {
      if (binding.none) continue;
      const value = this.fromStored(binding, file, binding.scope ? this.symbolsById.get(binding.scope) : scope);
      if (!value) return null;
      if (binding.ann) return value; // a declared type wins
      if (result && (result.kind !== value.kind || result.id !== value.id)) return null;
      result = value;
    }
    return result;
  }

  fromStored(binding, file, scope) {
    if (binding.ann) return this.annotation(binding.ann, file, scope);
    if (binding.import) return this.fromBinding(this.bindingOfImport(binding.import, file));
    if (binding.expr) return this.evaluate(binding.expr, file, scope);
    if (binding.iter) { const value = this.evaluate(binding.iter, file, scope); return value?.kind === 'iter' ? this.annotation(value.of, value.file, value.scope, value.self) : value?.kind === 'external' ? value : null; }
    if (binding.with) return this.entered(this.evaluate(binding.with, file, scope));
    return null;
  }

  /** `with value as x`: what x is. */
  entered(value) {
    if (value?.kind === 'iter') return this.annotation(value.of, value.file, value.scope, value.self); // @contextmanager
    if (value?.kind === 'external') return value;
    if (value?.kind !== 'instance') return null;
    const cls = this.symbolsById.get(value.id);
    const enter = this.findMember(cls, '__enter__') ?? this.findMember(cls, '__aenter__');
    return enter ? this.returnType(enter, value) : null;
  }

  annotation(text, file, scope, self = null) {
    const parsed = parseAnnotation(text);
    if (!parsed) return null;
    if (parsed.iter) return { kind: 'iter', of: parsed.iter, file, scope, self };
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
      if (info.returns) return this.annotation(info.returns, symbol.file, symbol, self);
      if (!info.rets.length) return null;
      let result = null;
      for (const expression of info.rets) {
        const value = expression && expression[0] === 'n' && expression[1] === info.first && self ? self : this.evaluate(expression, symbol.file, symbol);
        if (!value || value.kind === 'function' || (result && (result.kind !== value.kind || result.id !== value.id))) return null;
        result = value;
      }
      return result;
    });
  }

  /** Type of an attribute that is not a method: declared on the class or assigned on self, along the bases. */
  attribute(classId, name) {
    return this.#guard(`a:${classId}:${name}`, () => {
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
    return this.#guard(`e:${file}:${scope?.id ?? ''}:${JSON.stringify(expression)}`, () => {
      const [tag, first, attr] = expression;
      if (tag === 'n') return this.name(first, file, scope);
      if (tag === '|') return this.union([{ expr: first }, { expr: attr }], file, scope);
      if (tag === 'a') {
        const object = this.evaluate(first, file, scope);
        if (!object) return null;
        if (object.kind === 'external') return object;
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
        return callee?.kind === 'external' ? callee : null;
      }
      if (tag === 's') {
        const object = this.evaluate(first, file, scope);
        return object?.kind === 'iter' ? this.annotation(object.of, object.file, object.scope, object.self) : object?.kind === 'external' ? object : null;
      }
      return null;
    });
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
    return this.union(local.bindings, file, local.scope);
  }
}
