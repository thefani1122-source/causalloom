/**
 * Lightweight type evaluation for the Rust adapter.
 *
 * Rust requires types on parameters, fields, constants and return values, so
 * the type of most method receivers can be read off the source:
 *   collection (one file, Tree-sitter): local bindings with their lexical range,
 *     signatures, field types, type aliases and generic bounds, as text and
 *     small serializable expressions;
 *   evaluation (whole project): which struct, enum or trait a receiver is.
 *
 * A small model of the standard library covers the wrappers that sit between a
 * value and its method: Box/Rc/Arc/Ref, Option/Result, `?`, collections and
 * iterators. Associated types, trait-driven conversions and closures that
 * return values are not followed; the answer is then "unknown", never a guess.
 *
 * Expressions: ['n', name, offset, functionId]  ['f', object, field]  ['m', object, method, turbofish?]
 *   ['p', segments, firstArgument?] path call   ['v', segments] value path   ['T', type text]
 *   ['?', object] unwrapped   ['e', object] element   ['t', object, index] tuple item
 *   ['d', segments, field] field of a struct or enum variant   ['|', a, b] either
 */
import { namedChildren } from './treesitter.mjs';

const MAX_DEPTH = 24;
const compact = text => text.replace(/\s+/g, ' ');
export const pathSegments = text => text.replace(/\s+/g, '').replace(/::</g, '<').replace(/<.*>/s, '').split('::').filter(Boolean);
const ARGUMENT_MATTERS = /^(?:Some|Ok|(?:Box|Rc|Arc|Mutex|RwLock|RefCell|Cell|Pin|Cow)::(?:new|pin|clone|from|Borrowed|Owned))$/;

export function rustExpression(node, context, depth = 0) {
  if (!node || depth > MAX_DEPTH) return null;
  const inner = child => rustExpression(child, context, depth + 1);
  switch (node.type) {
    case 'identifier': case 'self': return ['n', node.text, context.offset(node), context.functionId];
    case 'field_expression': { const object = inner(node.childForFieldName('value')); return object && ['f', object, node.childForFieldName('field')?.text]; }
    case 'call_expression': {
      let fn = node.childForFieldName('function');
      const turbofish = fn.type === 'generic_function' ? fn.childForFieldName('type_arguments')?.text : null;
      if (fn.type === 'generic_function') fn = fn.childForFieldName('function');
      if (fn.type === 'field_expression') { const object = inner(fn.childForFieldName('value')); return object && ['m', object, fn.childForFieldName('field')?.text, ...(turbofish ? [turbofish] : [])]; }
      if (fn.type !== 'identifier' && fn.type !== 'scoped_identifier') return null;
      const segments = pathSegments(fn.text);
      const first = ARGUMENT_MATTERS.test(segments.slice(-2).join('::')) ? inner(namedChildren(node.childForFieldName('arguments'))[0]) : null;
      return ['p', segments, ...(first ? [first] : [])];
    }
    case 'scoped_identifier': return ['v', pathSegments(node.text)];
    case 'struct_expression': return ['T', compact(node.childForFieldName('name')?.text ?? '')];
    case 'type_cast_expression': return ['T', compact(node.childForFieldName('type')?.text ?? '')];
    case 'try_expression': { const object = inner(namedChildren(node)[0]); return object && ['?', object]; }
    case 'index_expression': {
      const [object, index] = namedChildren(node);
      const value = inner(object);
      return value && (index?.type === 'range_expression' ? value : ['e', value]);
    }
    case 'reference_expression': return inner(node.childForFieldName('value'));
    case 'parenthesized_expression': case 'unary_expression': case 'await_expression': return inner(namedChildren(node)[0]);
    case 'block': { const last = node.lastNamedChild; return last && !/statement|declaration|_item$/.test(last.type) ? inner(last) : null; }
    case 'unsafe_block': return inner(namedChildren(node)[0]);
    case 'if_expression': {
      const alternative = node.childForFieldName('alternative');
      const a = inner(node.childForFieldName('consequence'));
      const b = alternative && inner(namedChildren(alternative)[0]);
      return a && b ? ['|', a, b] : a ?? b;
    }
    case 'match_expression': {
      const arms = namedChildren(node.childForFieldName('body')).filter(arm => arm.type === 'match_arm').map(arm => inner(arm.childForFieldName('value'))).filter(Boolean).slice(0, 3);
      return arms.length ? arms.reduce((a, b) => ['|', a, b]) : null;
    }
    case 'macro_invocation': return node.childForFieldName('macro')?.text === 'vec' ? ['T', 'Vec<_>'] : null;
    default: return null;
  }
}

/** Closures given to these methods receive the element of the receiver. */
const ELEMENT_CLOSURES = new Set(['map', 'for_each', 'filter', 'any', 'all', 'and_then', 'find', 'position', 'flat_map', 'filter_map', 'take_while', 'skip_while', 'inspect', 'is_some_and', 'partition', 'find_map', 'max_by_key', 'min_by_key', 'sort_by_key', 'sort_by', 'sort_unstable_by', 'sort_unstable_by_key', 'retain', 'map_or', 'map_or_else']);

const genericsOf = node => {
  const out = {};
  for (const parameter of namedChildren(node.childForFieldName('type_parameters') ?? { namedChildCount: 0 })) {
    if (parameter.type !== 'type_parameter') continue;
    out[parameter.childForFieldName('name')?.text] = (parameter.childForFieldName('bounds')?.text ?? '').replace(/^:\s*/, '');
  }
  for (const clause of namedChildren(node).filter(child => child.type === 'where_clause')) for (const predicate of namedChildren(clause)) {
    const left = predicate.childForFieldName('left')?.text;
    if (left && Object.hasOwn(out, left)) out[left] = [out[left], (predicate.childForFieldName('bounds')?.text ?? '').replace(/^:\s*/, '')].filter(Boolean).join(' + ');
  }
  return out;
};

export class RustTypeCollector {
  constructor() {
    this.functions = {}; // function id → { ret, generics }
    this.types = {};     // struct/enum/type/impl id → { generics: [names], bounds, fields | variants | alias | self, deref }
    this.values = {};    // const/static id → type text
    this.locals = {};    // name → [[start, end, functionId, { t } | { x }]]
  }

  bind(name, start, end, functionId, value) { (Object.hasOwn(this.locals, name) ? this.locals[name] : (this.locals[name] = [])).push([start, end, functionId, value]); }

  /** Bind every name of a pattern matched against `expression` (or a declared type). */
  pattern(node, expression, typeText, start, end, context) {
    if (!node) return;
    const again = (child, value, text = null) => this.pattern(child, value, text, start, end, context);
    const step = (tag, extra) => (typeText ? [tag, ['T', typeText], ...extra] : expression ? [tag, expression, ...extra] : null);
    switch (node.type) {
      case 'identifier':
        if (/^[A-Z]/.test(node.text)) return; // a constant or unit variant, not a binding
        this.bind(node.text, start, end, context.functionId, typeText ? { t: typeText } : expression ? { x: expression } : {});
        return;
      case 'shorthand_field_identifier': this.bind(node.text, start, end, context.functionId, expression ? { x: expression } : {}); return;
      case 'mut_pattern': case 'ref_pattern': case 'reference_pattern': case 'match_pattern': again(namedChildren(node).find(child => child.type !== 'mutable_specifier'), expression, typeText); return;
      case 'captured_pattern': for (const child of namedChildren(node)) again(child, expression, typeText); return;
      case 'or_pattern': for (const child of namedChildren(node)) again(child, expression, typeText); return;
      case 'tuple_pattern': namedChildren(node).forEach((child, index) => again(child, step('t', [index]))); return;
      case 'slice_pattern': for (const child of namedChildren(node)) again(child, step('e', [])); return;
      case 'tuple_struct_pattern': {
        const type = node.childForFieldName('type');
        const segments = pathSegments(type?.text ?? '');
        const wrapped = ['Some', 'Ok'].includes(segments.at(-1));
        namedChildren(node).filter(child => child.id !== type?.id).forEach((child, index) => again(child, wrapped ? step('?', []) : segments.at(-1) === 'Err' ? null : ['d', segments, index]));
        return;
      }
      case 'struct_pattern': {
        const segments = pathSegments(node.childForFieldName('type')?.text ?? '');
        for (const field of namedChildren(node)) {
          if (field.type !== 'field_pattern') continue;
          const nameNode = field.childForFieldName('name');
          const inner = field.childForFieldName('pattern');
          const value = ['d', segments, nameNode?.text];
          if (inner) again(inner, value); else again(nameNode, value);
        }
      }
    }
  }

  declareFunction(id, node) {
    const ret = node.childForFieldName('return_type')?.text;
    this.functions[id] = { ...(ret ? { ret: compact(ret) } : {}), generics: genericsOf(node) };
    const body = node.childForFieldName('body');
    if (!body) return;
    const context = { functionId: id };
    for (const parameter of namedChildren(node.childForFieldName('parameters') ?? { namedChildCount: 0 })) {
      if (parameter.type === 'self_parameter') this.bind('self', body.startIndex, body.endIndex, id, { t: 'Self' });
      else if (parameter.type === 'parameter') {
        const pattern = parameter.childForFieldName('pattern');
        if (pattern?.type === 'self') this.bind('self', body.startIndex, body.endIndex, id, { t: 'Self' });
        else this.pattern(pattern, null, compact(parameter.childForFieldName('type')?.text ?? ''), body.startIndex, body.endIndex, context);
      }
    }
  }

  declareType(id, node) {
    const record = { generics: Object.keys(genericsOf(node)), bounds: genericsOf(node) };
    const fieldsOf = list => {
      const fields = {};
      let index = 0;
      for (const child of namedChildren(list ?? { namedChildCount: 0 })) {
        if (list.type === 'field_declaration_list') { if (child.type === 'field_declaration') fields[child.childForFieldName('name')?.text] = compact(child.childForFieldName('type')?.text ?? ''); }
        else if (!['visibility_modifier', 'attribute_item', 'line_comment', 'block_comment'].includes(child.type)) fields[index++] = compact(child.text);
      }
      return fields;
    };
    if (node.type === 'type_item') record.alias = compact(node.childForFieldName('type')?.text ?? '');
    else if (node.type === 'enum_item') {
      record.variants = {};
      for (const variant of namedChildren(node.childForFieldName('body') ?? { namedChildCount: 0 })) if (variant.type === 'enum_variant') record.variants[variant.childForFieldName('name')?.text] = fieldsOf(variant.childForFieldName('body'));
    } else if (node.type === 'impl_item') {
      record.self = compact(node.childForFieldName('type')?.text ?? '');
      const assigned = {};
      for (const item of namedChildren(node.childForFieldName('body') ?? { namedChildCount: 0 })) if (item.type === 'type_item' || item.type === 'associated_type') assigned[item.childForFieldName('name')?.text] = compact(item.childForFieldName('type')?.text ?? '');
      record.assigned = assigned;
    } else if (node.type === 'trait_item') {
      // `type Captures: Captures;` — known only by its bound.
      record.assigned = {};
      for (const item of namedChildren(node.childForFieldName('body') ?? { namedChildCount: 0 })) if (item.type === 'associated_type') { const bounds = item.childForFieldName('bounds')?.text; if (bounds) record.assigned[item.childForFieldName('name')?.text] = `dyn ${compact(bounds).replace(/^:\s*/, '')}`; }
    } else record.fields = fieldsOf(node.childForFieldName('body') ?? namedChildren(node).find(child => child.type === 'ordered_field_declaration_list'));
    this.types[id] = record;
  }

  /** Local bindings introduced by a statement or expression. */
  visit(node, context) {
    const end = child => (child ? child.endIndex : 0);
    switch (node.type) {
      case 'let_declaration': {
        const type = node.childForFieldName('type')?.text;
        const value = rustExpression(node.childForFieldName('value'), context);
        const usable = type && !/^_$|<\s*_\s*>/.test(type) ? compact(type) : null;
        this.pattern(node.childForFieldName('pattern'), usable ? null : value, usable, node.endIndex, end(node.parent), context);
        return;
      }
      case 'let_condition': {
        let holder = node.parent;
        while (holder && !['if_expression', 'while_expression', 'match_arm', 'block'].includes(holder.type)) holder = holder.parent;
        const body = holder?.childForFieldName('consequence') ?? holder?.childForFieldName('body') ?? holder;
        this.pattern(node.childForFieldName('pattern'), rustExpression(node.childForFieldName('value'), context), null, node.endIndex, end(body), context);
        return;
      }
      case 'for_expression': {
        const body = node.childForFieldName('body');
        const value = rustExpression(node.childForFieldName('value'), context);
        this.pattern(node.childForFieldName('pattern'), value && ['e', value], null, body.startIndex, body.endIndex, context);
        return;
      }
      case 'match_expression': {
        const value = rustExpression(node.childForFieldName('value'), context);
        for (const arm of namedChildren(node.childForFieldName('body'))) if (arm.type === 'match_arm') this.pattern(arm.childForFieldName('pattern'), value, null, arm.startIndex, arm.endIndex, context);
        return;
      }
      case 'closure_expression': {
        const call = node.parent?.type === 'arguments' ? node.parent.parent : null;
        const method = call?.childForFieldName('function');
        const element = method?.type === 'field_expression' && ELEMENT_CLOSURES.has(method.childForFieldName('field')?.text) ? rustExpression(method.childForFieldName('value'), context) : null;
        const body = node.childForFieldName('body');
        for (const parameter of namedChildren(node.childForFieldName('parameters') ?? { namedChildCount: 0 })) {
          if (parameter.type === 'parameter') this.pattern(parameter.childForFieldName('pattern'), null, compact(parameter.childForFieldName('type')?.text ?? ''), body.startIndex, body.endIndex, context);
          else this.pattern(parameter, element && ['e', element], null, body.startIndex, body.endIndex, context);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Type text → structure.

const parsed = new Map();
/** { head: segments, args: [type], bounds?: [type], tuple?: [type], element?: type, binding?: name } or null. */
export function parseRustType(text) {
  if (parsed.has(text)) return parsed.get(text);
  if (parsed.size > 20000) parsed.clear();
  let at = 0;
  const space = () => { while (/\s/.test(text[at] ?? '')) at++; };
  const eat = token => { space(); if (text.startsWith(token, at)) { at += token.length; return true; } return false; };
  const word = () => { space(); const match = /^[A-Za-z_]\w*/.exec(text.slice(at)); if (match) at += match[0].length; return match?.[0] ?? null; };
  const lifetime = () => { space(); const match = /^'\w+/.exec(text.slice(at)); if (match) at += match[0].length; return !!match; };
  const list = close => { const out = []; for (;;) { if (eat(close)) return out; if (!lifetime()) { const item = type(); if (!item) return out; out.push(item); } if (!eat(',')) { eat(close); return out; } } };
  const bounds = () => { const out = []; do { eat('?'); if (!lifetime()) { const bound = type(true); if (bound) out.push(bound); } } while (eat('+')); return out; };
  function type(single = false, depth = 0) {
    space();
    if (depth > 12) return null;
    if (eat('&')) { lifetime(); if (/^\s*mut\b/.test(text.slice(at))) { space(); at += 3; } return type(single, depth + 1); }
    if (eat('*')) { word(); return type(single, depth + 1); }
    if (eat('(')) { const items = list(')'); return items.length === 1 ? items[0] : { tuple: items }; }
    if (eat('[')) { const element = type(false, depth + 1); while (at < text.length && text[at] !== ']') at++; eat(']'); return { head: ['Vec'], args: [element].filter(Boolean) }; }
    if (eat('<')) { // <T as Trait>::Item
      let nesting = 1;
      while (at < text.length && nesting) { if (text[at] === '<') nesting++; else if (text[at] === '>') nesting--; at++; }
      return null;
    }
    if (/^(?:dyn|impl)\b/.test(text.slice(at))) { at += 3 + Number(text[at] === 'i'); return { bounds: bounds() }; }
    const head = [];
    let args = [];
    eat('::');
    for (;;) {
      const segment = word();
      if (!segment) break;
      head.push(segment);
      if (eat('::<') || eat('<')) args = list('>');
      else if (eat('(')) { list(')'); if (eat('->')) type(false, depth + 1); }
      if (!eat('::')) break;
    }
    if (!head.length) return null;
    if (eat('=')) { const value = type(false, depth + 1); return value && { ...value, binding: head[0] }; }
    return { head, args };
  }
  const result = type();
  parsed.set(text, result);
  return result;
}

const POINTERS = new Set(['Box', 'Rc', 'Arc', 'Pin', 'Cow', 'Ref', 'RefMut', 'MutexGuard', 'RwLockReadGuard', 'RwLockWriteGuard', 'ManuallyDrop', 'LazyLock', 'Lazy']);
const LISTS = new Set(['Vec', 'VecDeque', 'HashSet', 'BTreeSet', 'BinaryHeap', 'LinkedList']);
const MAPS = new Set(['HashMap', 'BTreeMap']);
const CELLS = new Set(['Mutex', 'RwLock', 'RefCell', 'Cell', 'OnceCell', 'OnceLock']);
const SAME_WRAPPER = new Set(['as_ref', 'as_mut', 'as_deref', 'as_deref_mut', 'clone', 'cloned', 'copied', 'take', 'filter', 'or', 'or_else', 'map_err', 'context', 'with_context', 'ok_or', 'ok_or_else', 'ok', 'inspect', 'replace', 'inspect_err']);
const UNWRAP = new Set(['unwrap', 'expect', 'unwrap_or', 'unwrap_or_else', 'unwrap_or_default', 'get_or_insert_with', 'get_or_insert', 'insert']);
const SAME_ITERATOR = new Set(['filter', 'rev', 'skip', 'take', 'by_ref', 'peekable', 'chain', 'cloned', 'copied', 'inspect', 'take_while', 'skip_while', 'step_by', 'into_iter', 'fuse', 'cycle', 'iter']);
const ITERATOR_ITEM = new Set(['next', 'last', 'nth', 'find', 'max_by_key', 'min_by_key', 'max', 'min', 'max_by', 'min_by', 'peek', 'next_back', 'peek_mut', 'next_if']);
const LIST_ITEM = new Set(['first', 'last', 'get', 'get_mut', 'pop', 'first_mut', 'last_mut', 'pop_front', 'pop_back', 'front', 'back', 'front_mut', 'back_mut']);
const TRANSPARENT = new Set(['clone', 'to_owned', 'borrow', 'borrow_mut', 'as_ref', 'as_mut', 'deref', 'deref_mut', 'by_ref', 'into', 'into_inner', 'into_iter', 'await']);
const std = (head, ...args) => ({ kind: 'std', head, args });
const EXTERNAL = { kind: 'external' };

/** Values: { kind: 'type', symbol, args } | { kind: 'std', head, args } | { kind: 'iter', of } | { kind: 'tuple', items } | external | null. */
export class RustTypeEvaluator {
  /** @param {{ typesOf(file), symbolsById, resolvePath(file, scope, segments), scopeOf(symbol), implOf(symbol), findMethod(typeSymbol, name), implsOf(id) }} project */
  constructor(project) { Object.assign(this, project); this.memo = new Map(); this.active = new Set(); }

  #guard(key, compute) {
    if (this.memo.has(key)) return this.memo.get(key);
    if (this.active.has(key) || this.active.size > 80) return null;
    this.active.add(key);
    let value = null;
    try { value = compute(); } finally { this.active.delete(key); }
    this.memo.set(key, value);
    return value;
  }

  /** `where`: the symbol whose names and generics are visible; `self`: the value `Self` stands for. */
  type(node, where, self = null, generics = null, depth = 0) {
    if (!node || depth > 10) return null;
    const again = child => this.type(child, where, self, generics, depth + 1);
    if (node.tuple) return { kind: 'tuple', items: node.tuple.map(again) };
    if (node.bounds) return this.bound(node.bounds, where, self, generics, depth);
    const { head, args } = node;
    const name = head.at(-1);
    if (head[0] === 'Self') {
      if (head.length === 1) return self ?? this.selfOf(where);
      // Self::Item as the receiver defines it, else as the surrounding impl or trait declares it.
      const owners = [...(self?.kind === 'type' ? this.implsOf(self.symbol.id) : []), this.implOf(where)].filter(Boolean);
      const impl = owners.find(owner => this.typesOf(owner.file)?.types[owner.id]?.assigned?.[name]);
      const assigned = impl && this.typesOf(impl.file).types[impl.id].assigned[name];
      return assigned ? this.type(parseRustType(assigned), impl, self, null, depth + 1) : null;
    }
    if (head.length === 1) {
      if (generics && Object.hasOwn(generics, name) && generics[name]) return generics[name];
      for (let scope = where; scope; scope = this.symbolsById.get(scope.container)) {
        const info = this.typesOf(scope.file);
        const bounds = info?.functions[scope.id]?.generics ?? info?.types[scope.id]?.bounds;
        if (bounds && Object.hasOwn(bounds, name)) return bounds[name] ? this.bound(parseRustType(`dyn ${bounds[name]}`)?.bounds ?? [], where, self, generics, depth) : null;
      }
    }
    const target = this.resolvePath(where.file, this.scopeOf(where), head);
    if (target?.kind === 'symbol') {
      const symbol = target.symbol;
      const info = this.typesOf(symbol.file)?.types[symbol.id];
      if (symbol.kind === 'type') return info ? this.type(parseRustType(info.alias), symbol, null, Object.fromEntries(info.generics.map((parameter, index) => [parameter, args[index] ? again(args[index]) : null])), depth + 1) : null;
      return ['struct', 'enum', 'trait'].includes(symbol.kind) ? { kind: 'type', symbol, args: args.map(again) } : null;
    }
    if (POINTERS.has(name)) return args.length ? again(args[0]) : null;
    if (name === 'Option' || name === 'Result' || LISTS.has(name) || MAPS.has(name) || CELLS.has(name)) return std(name, ...args.map(again));
    return target?.kind === 'external' || /^(?:[iu](?:8|16|32|64|128|size)|f32|f64|bool|char|str|String|PathBuf|Path|OsString|OsStr)$/.test(name) ? EXTERNAL : null;
  }

  bound(bounds, where, self, generics, depth) {
    for (const bound of bounds) {
      if (!bound?.head) continue;
      if (/^(?:Double(?:Ended)?|Exact(?:Size)?|)(?:Into)?Iterator$/.test(bound.head.at(-1))) {
        const item = bound.args.find(arg => arg.binding === 'Item');
        return { kind: 'iter', of: item ? this.type(item, where, self, generics, depth + 1) : null };
      }
      if (/^As(?:Ref|Mut)$|^Into$|^Borrow$/.test(bound.head.at(-1)) && bound.args.length) return this.type(bound.args[0], where, self, generics, depth + 1);
      const value = this.type(bound, where, self, generics, depth + 1);
      if (value?.kind === 'type') return value;
    }
    return null;
  }

  selfOf(where) {
    const owner = this.implOf(where);
    if (!owner) return where && ['struct', 'enum'].includes(where.kind) ? { kind: 'type', symbol: where, args: [] } : null;
    if (owner.kind === 'trait') return { kind: 'type', symbol: owner, args: [] };
    return this.#guard(`self:${owner.id}`, () => this.type(parseRustType(this.typesOf(owner.file)?.types[owner.id]?.self ?? ''), owner));
  }

  /** Names of the generics visible in `where`, taken from the arguments of the value's type. */
  genericsFor(value, where) {
    if (value?.kind !== 'type' || !value.args.some(Boolean)) return null;
    const info = this.typesOf(value.symbol.file)?.types[value.symbol.id];
    let names = info?.generics ?? [];
    const impl = where && this.implOf(where);
    if (impl?.kind === 'impl') names = (parseRustType(this.typesOf(impl.file)?.types[impl.id]?.self ?? '')?.args ?? []).map(arg => (arg.head?.length === 1 ? arg.head[0] : null));
    return Object.fromEntries(names.map((name, index) => [name, value.args[index] ?? null]).filter(([name]) => name));
  }

  text(text, where, self = null, generics = null) { return this.type(parseRustType(text), where, self, generics); }

  returns(symbol, self = null) {
    const info = this.typesOf(symbol.file)?.functions[symbol.id];
    return info?.ret ? this.text(info.ret, symbol, self?.kind === 'type' && self.symbol.kind === 'trait' && this.implOf(symbol)?.kind === 'impl' ? null : self, this.genericsFor(self, symbol)) : null;
  }

  element(value) {
    if (!value) return null;
    if (value.kind === 'iter') return value.of;
    if (value.kind === 'external') return EXTERNAL;
    if (value.kind === 'std') return MAPS.has(value.head) ? { kind: 'tuple', items: value.args } : value.args[0] ?? null;
    if (value.kind === 'type') { // a project iterator: impl Iterator for X { type Item = … }
      for (const impl of this.implsOf(value.symbol.id)) {
        const item = this.typesOf(impl.file)?.types[impl.id]?.assigned?.Item;
        if (item) return this.text(item, impl, value, this.genericsFor(value, impl));
      }
    }
    return null;
  }

  field(value, name) {
    if (value?.kind === 'tuple') return value.items[Number(name)] ?? null;
    if (value?.kind !== 'type') return value?.kind === 'external' ? EXTERNAL : null;
    const fields = this.typesOf(value.symbol.file)?.types[value.symbol.id]?.fields;
    if (fields && Object.hasOwn(fields, name)) return this.text(fields[name], value.symbol, value, this.genericsFor(value));
    const target = this.dereferenced(value);
    return target ? this.field(target, name) : null;
  }

  /** The type `*value` has when the project implements Deref for it. */
  dereferenced(value) {
    if (value?.kind !== 'type') return null;
    for (const impl of this.implsOf(value.symbol.id)) {
      const target = impl.traitName === 'Deref' && this.typesOf(impl.file)?.types[impl.id]?.assigned?.Target;
      if (target) return this.text(target, impl, value, this.genericsFor(value, impl));
    }
    return null;
  }

  /** Method symbol called by `value.name()`: { symbols } | external | null. */
  method(value, name, depth = 0) {
    if (!value) return null;
    if (value.kind !== 'type') return { external: true };
    const symbols = this.findMethod(value.symbol, name);
    if (symbols.length) return { symbols, receiver: value };
    const target = depth < 3 ? this.dereferenced(value) : null;
    return target ? this.method(target, name, depth + 1) : null;
  }

  callMethod(value, name, turbofish) {
    if (!value) return null;
    if (value.kind === 'external') return TRANSPARENT.has(name) ? EXTERNAL : null;
    if (value.kind === 'type') {
      const found = this.method(value, name);
      if (found?.symbols) return this.returns(found.symbols[0], found.receiver);
      if (TRANSPARENT.has(name)) return value;
      const item = this.element(value);
      return item ? this.callMethod({ kind: 'iter', of: item }, name, turbofish) : null;
    }
    if (value.kind === 'iter') {
      if (SAME_ITERATOR.has(name)) return value;
      if (ITERATOR_ITEM.has(name)) return std('Option', value.of);
      if (name === 'enumerate') return { kind: 'iter', of: { kind: 'tuple', items: [EXTERNAL, value.of] } };
      if (name === 'collect' && turbofish) return /Vec/.test(turbofish) ? std('Vec', value.of) : null;
      return null;
    }
    if (value.kind !== 'std') return null;
    const { head, args } = value;
    if (head === 'Option' || head === 'Result') return SAME_WRAPPER.has(name) ? std(name === 'ok' ? 'Option' : head, args[0]) : UNWRAP.has(name) ? args[0] ?? null : /^(?:into_)?iter(?:_mut)?$/.test(name) ? { kind: 'iter', of: args[0] ?? null } : null;
    if (CELLS.has(head)) return ['lock', 'read', 'write', 'try_lock', 'try_borrow', 'try_borrow_mut'].includes(name) ? std('Result', args[0]) : ['get', 'get_mut'].includes(name) && /^Once/.test(head) ? std('Option', args[0]) : ['borrow', 'borrow_mut', 'get', 'get_mut', 'into_inner', 'get_or_init', 'take', 'replace'].includes(name) ? args[0] ?? null : null;
    if (MAPS.has(head)) {
      if (['get', 'get_mut', 'remove'].includes(name)) return std('Option', args[1]);
      if (['values', 'values_mut', 'into_values'].includes(name)) return { kind: 'iter', of: args[1] ?? null };
      if (['keys', 'into_keys'].includes(name)) return { kind: 'iter', of: args[0] ?? null };
      return /^(?:(?:into_)?iter(?:_mut)?|drain)$/.test(name) ? { kind: 'iter', of: { kind: 'tuple', items: args } } : TRANSPARENT.has(name) ? value : null;
    }
    if (/^(?:(?:into_)?iter(?:_mut)?|drain)$/.test(name)) return { kind: 'iter', of: args[0] ?? null };
    if (LIST_ITEM.has(name)) return std('Option', args[0]);
    return TRANSPARENT.has(name) || ['to_vec', 'as_slice', 'as_mut_slice'].includes(name) ? value : null;
  }

  local(name, offset, functionId, file) {
    const table = this.typesOf(file)?.locals;
    if (!table || !Object.hasOwn(table, name)) return null;
    let best = null;
    for (const entry of table[name]) if (entry[2] === functionId && entry[0] <= offset && offset < entry[1] && (!best || entry[0] >= best[0])) best = entry;
    return best;
  }

  evaluate(expression, where) {
    if (!expression) return null;
    return this.#guard(`${where.file}\0${this.scopeOf(where).join('::')}\0${this.implOf(where)?.id ?? ''}\0${JSON.stringify(expression)}`, () => {
      const [tag, a, b, c] = expression;
      switch (tag) {
        case 'n': {
          const binding = this.local(a, b, c, where.file);
          if (binding) return binding[3].t ? this.text(binding[3].t, where) : binding[3].x ? this.evaluate(binding[3].x, where) : null;
          return this.valuePath([a], where);
        }
        case 'v': return this.valuePath(a, where);
        case 'T': return this.text(a, where);
        case 'f': return this.field(this.evaluate(a, where), b);
        case 't': { const value = this.evaluate(a, where); return value?.kind === 'tuple' ? value.items[b] ?? null : null; }
        case '?': { const value = this.evaluate(a, where); return value?.kind === 'std' && ['Option', 'Result'].includes(value.head) ? value.args[0] ?? null : value?.kind === 'external' ? value : null; }
        case 'e': { const value = this.evaluate(a, where); return value?.kind === 'std' && MAPS.has(value.head) ? value.args[1] ?? null : this.element(value); }
        case '|': return this.evaluate(a, where) ?? this.evaluate(b, where);
        case 'd': return this.variantField(a, b, where);
        case 'm': return this.callMethod(this.evaluate(a, where), b, c);
        case 'p': return this.callPath(a, b, where);
        default: return null;
      }
    });
  }

  valuePath(segments, where) {
    if (segments.length > 1) { // Enum::Variant, Self::CONST
      const type = this.type({ head: segments.slice(0, -1), args: [] }, where);
      if (type?.kind === 'type' && type.symbol.kind === 'enum') return type;
    }
    const target = this.resolvePath(where.file, this.scopeOf(where), segments);
    if (target?.kind !== 'symbol') return null;
    const text = this.typesOf(target.symbol.file)?.values[target.symbol.id];
    return text ? this.text(text, target.symbol) : target.symbol.kind === 'struct' ? { kind: 'type', symbol: target.symbol, args: [] } : null;
  }

  variantField(segments, field, where) {
    const direct = this.type({ head: segments, args: [] }, where);
    if (direct?.kind === 'type' && direct.symbol.kind === 'struct') return this.field(direct, field);
    let owner = segments.length > 1 ? this.type({ head: segments.slice(0, -1), args: [] }, where) : null;
    if (!owner) return null;
    if (owner.kind !== 'type') return null;
    const variant = this.typesOf(owner.symbol.file)?.types[owner.symbol.id]?.variants?.[segments.at(-1)];
    return variant && Object.hasOwn(variant, field) ? this.text(variant[field], owner.symbol, owner) : null;
  }

  callPath(segments, argument, where) {
    const name = segments.at(-1);
    const target = this.resolvePath(where.file, this.scopeOf(where), segments);
    if (target?.kind === 'symbol') {
      if (['function', 'method'].includes(target.symbol.kind)) return this.returns(target.symbol);
      return target.symbol.kind === 'struct' ? { kind: 'type', symbol: target.symbol, args: [] } : null; // tuple struct
    }
    if (segments.length === 1) return name === 'Some' ? std('Option', this.evaluate(argument, where)) : name === 'Ok' ? std('Result', this.evaluate(argument, where)) : name === 'Self' ? this.selfOf(where) : null;
    const head = segments.at(-2);
    const owner = this.type({ head: segments.slice(0, -1), args: [] }, where);
    if (owner?.kind === 'type') {
      const [method] = this.findMethod(owner.symbol, name);
      if (method) return this.returns(method, owner);
      if (name === 'default' || name === 'from') return owner;
      return owner.symbol.kind === 'enum' ? owner : null; // Enum::Variant(…)
    }
    if (argument && (POINTERS.has(head) || CELLS.has(head))) { const value = this.evaluate(argument, where); return CELLS.has(head) && name !== 'clone' ? std(head, value) : value; }
    return owner?.kind === 'external' ? EXTERNAL : null;
  }
}
