/**
 * Rust adapter (Tree-sitter, syntactic).
 *
 * Extracts functions, structs, enums, unions, traits (with required and
 * default methods), impl blocks and their methods, inline modules, consts,
 * statics, type aliases and macro_rules definitions, plus `use` declarations,
 * call sites (including method calls and macro invocations) and
 * `impl Trait for Type` edges.
 *
 * Module paths come from file layout (src/lib.rs / main.rs → crate root,
 * src/a.rs or src/a/mod.rs → a, src/a/b.rs → a::b) and inline `mod` blocks.
 * Resolution follows only visible bindings: items in the same module, `use`
 * paths (crate::, self::, super::, workspace crates), `Type::assoc()`
 * through impl blocks, and method calls whose receiver type is written in the
 * source: parameters, fields, return types, annotated or constructed locals
 * (rust-types.mjs). Call sites inside the arguments of expression-like macros
 * (assert!, format!, vec!, …) are read too. `#[path]` attributes,
 * macro-generated items and cfg-dependent modules are not modelled. Every resolved relationship is labelled heuristic-inference.
 */
import path from 'node:path';
import { EVIDENCE, LEVEL, RESOLUTION, emptyFacts, makeOrdinalCounter, moduleSymbolId, normalizeSignature, symbolId, textHash } from './contract.mjs';
import { endLineOf, lineOf, loadGrammar, namedChildren, spanOfNode, walk, withTree } from './treesitter.mjs';
import { RustTypeCollector, RustTypeEvaluator, rustExpression, pathSegments } from './rust-types.mjs';

const LANGUAGE = 'rust';
const STD_ROOTS = new Set(['std', 'core', 'alloc']);
const PRELUDE = new Set(['Ok', 'Err', 'Some', 'None', 'Box', 'Vec', 'String', 'Option', 'Result', 'drop', 'Default', 'From', 'Into', 'Iterator', 'ToString', 'ToOwned', 'Clone', 'PartialEq', 'Rc', 'Arc']);
let parser = null;
const FUNCTIONS = new Set(['function', 'method', 'method-signature']);
const TYPE_SCOPES = new Set(['let_declaration', 'let_condition', 'for_expression', 'match_expression', 'closure_expression']);

function visibilityOf(node) {
  const modifier = namedChildren(node).find(child => child.type === 'visibility_modifier');
  if (!modifier) return 'private';
  const text = modifier.text.replace(/\s+/g, '');
  return text === 'pub' ? 'public' : text === 'pub(crate)' ? 'crate' : text.startsWith('pub(super') ? 'super' : 'restricted';
}

function paramsOf(parametersNode) {
  const names = [];
  for (const child of parametersNode ? namedChildren(parametersNode) : []) {
    if (child.type === 'parameter') names.push(child.childForFieldName('pattern')?.text ?? '_');
    else if (child.type === 'variadic_parameter') return { min: names.length, max: null, names: [...names, '...'] };
  }
  return { min: names.length, max: names.length, names };
}

function signatureOf(node, content) {
  const body = node.childForFieldName('body');
  return normalizeSignature(content.slice(node.startIndex, body ? body.startIndex : node.endIndex).replace(/[;{]\s*$/, ''));
}

function typeName(typeNode) {
  if (!typeNode) return null;
  if (typeNode.type === 'generic_type') return typeName(typeNode.childForFieldName('type'));
  if (typeNode.type === 'scoped_type_identifier') return typeNode.childForFieldName('name')?.text ?? typeNode.text;
  if (typeNode.type === 'reference_type') return typeName(typeNode.childForFieldName('type'));
  return typeNode.text.replace(/<.*$/s, '');
}

function consumptionOf(node) {
  const parent = node.parent;
  if (!parent) return 'other';
  if (parent.type === 'await_expression') return 'await';
  if (parent.type === 'try_expression') return 'try-propagate';
  if (parent.type === 'field_expression') return 'chained';
  if (parent.type === 'return_expression') return 'return';
  if (parent.type === 'expression_statement') return 'statement';
  if (parent.type === 'let_declaration' || parent.type === 'assignment_expression') return 'assigned';
  if (parent.type === 'arguments') return 'argument';
  if (parent.type === 'block' && parent.lastNamedChild?.id === node.id) return 'return';
  if (['if_expression', 'while_expression', 'binary_expression', 'unary_expression'].includes(parent.type)) return 'condition';
  return 'other';
}

/** Flatten a use tree into { path: ['crate','a','b'], alias, wildcard }. */
function flattenUse(node, prefix = []) {
  if (!node) return [];
  const segments = text => text.split('::').map(part => part.trim()).filter(Boolean);
  switch (node.type) {
    case 'identifier': case 'scoped_identifier': case 'crate': case 'self': case 'super': case 'metavariable': {
      const full = [...prefix, ...segments(node.text)];
      // `use a::b::{self}` binds the module `b` itself.
      if (full.length > 1 && full.at(-1) === 'self') return [{ path: full.slice(0, -1), alias: null }];
      return [{ path: full, alias: null }];
    }
    case 'use_as_clause':
      return [{ path: [...prefix, ...segments(node.childForFieldName('path')?.text ?? '')], alias: node.childForFieldName('alias')?.text ?? null }];
    case 'use_wildcard':
      return [{ path: [...prefix, ...segments(node.text.replace(/::\s*\*$/, ''))], alias: null, wildcard: true }];
    case 'use_list':
      return namedChildren(node).flatMap(child => flattenUse(child, prefix));
    case 'scoped_use_list': {
      const pathNode = node.childForFieldName('path');
      return flattenUse(node.childForFieldName('list'), [...prefix, ...(pathNode ? segments(pathNode.text) : [])]);
    }
    default: return [];
  }
}

function extract(filePath, content, adapter) {
  const facts = emptyFacts(filePath, LANGUAGE, null, adapter);
  const types = new RustTypeCollector();
  facts.loads = [];
  withTree(parser, content, tree => {
    const root = tree.rootNode;
    const nextOrdinal = makeOrdinalCounter();
    const moduleSymbol = {
      id: moduleSymbolId(LANGUAGE, filePath), name: path.posix.basename(filePath), qualifiedName: '<module>', kind: 'module', language: LANGUAGE, file: filePath,
      startLine: 1, startColumn: 1, endLine: endLineOf(root), endColumn: 1, container: null, exported: null, signature: '', bodyHash: textHash(content), modPath: []
    };
    facts.symbols.push(moduleSymbol);
    facts.modDecls = []; // `mod foo;` declarations (file modules)
    const ownerOf = new Map([[root.id, moduleSymbol]]);
    const symbolsById = new Map([[moduleSymbol.id, moduleSymbol]]);
    const containerFor = node => {
      for (let current = node.parent; current; current = current.parent) if (ownerOf.has(current.id)) return ownerOf.get(current.id);
      return moduleSymbol;
    };
    const add = (node, name, kind, container, extra = {}) => {
      const prefix = container.kind === 'module' ? '' : container.kind === 'impl' ? `${container.selfType}.` : `${container.qualifiedName}.`;
      const qualifiedName = `${prefix}${name}`;
      const visibility = extra.visibility ?? visibilityOf(node);
      const symbol = {
        id: symbolId(LANGUAGE, filePath, qualifiedName, kind, nextOrdinal(qualifiedName, kind)), name, qualifiedName, kind, language: LANGUAGE, file: filePath,
        ...spanOfNode(node), container: container.id, visibility, exported: extra.exported ?? (visibility === 'public'),
        signature: signatureOf(node, content), bodyHash: textHash(node.text), modPath: container.modPath ?? moduleSymbol.modPath, ...extra.fields
      };
      facts.symbols.push(symbol);
      symbolsById.set(symbol.id, symbol);
      ownerOf.set(node.id, symbol);
      return symbol;
    };

    const functionIdOf = symbol => { for (let current = symbol; current; current = symbolsById.get(current.container)) if (FUNCTIONS.has(current.kind)) return current.id; return null; };
    const visitNode = (node, inMacro = null) => {
      const container = () => inMacro?.owner ?? containerFor(node);
      const offset = target => target.startIndex + (inMacro?.offset ?? 0);
      if (!inMacro && TYPE_SCOPES.has(node.type)) types.visit(node, { functionId: functionIdOf(container()), offset });
      if (inMacro && !['call_expression', 'macro_invocation'].includes(node.type)) return;
      switch (node.type) {
        case 'mod_item': {
          const name = node.childForFieldName('name')?.text;
          const body = node.childForFieldName('body');
          if (!body) { facts.modDecls.push({ name, line: lineOf(node), visibility: visibilityOf(node) }); return false; }
          const parent = container();
          const symbol = add(node, name, 'namespace', parent);
          symbol.modPath = [...(parent.modPath ?? []), name];
          return;
        }
        case 'function_item': case 'function_signature_item': {
          const parent = container();
          const name = node.childForFieldName('name')?.text;
          if (!name) return;
          const parameters = node.childForFieldName('parameters');
          const hasSelf = !!parameters && namedChildren(parameters).some(child => child.type === 'self_parameter');
          const inType = parent.kind === 'impl' || parent.kind === 'trait';
          const kind = node.type === 'function_signature_item' ? 'method-signature' : inType ? 'method' : 'function';
          const modifiers = namedChildren(node).find(child => child.type === 'function_modifiers')?.text ?? '';
          const symbol = add(node, name, kind, parent, {
            ...(parent.kind === 'trait' ? { visibility: parent.visibility, exported: parent.exported } : parent.kind === 'impl' && parent.traitName ? { visibility: 'trait', exported: null } : {}),
            fields: { params: paramsOf(parameters), async: /\basync\b/.test(modifiers), static: inType && !hasSelf, unsafe: /\bunsafe\b/.test(modifiers) }
          });
          types.declareFunction(symbol.id, node);
          return;
        }
        case 'struct_item': case 'enum_item': case 'union_item': case 'trait_item': case 'type_item': {
          const name = node.childForFieldName('name')?.text;
          if (!name) return;
          const kind = { struct_item: 'struct', enum_item: 'enum', union_item: 'struct', trait_item: 'trait', type_item: 'type' }[node.type];
          types.declareType(add(node, name, kind, container()).id, node);
          return;
        }
        case 'impl_item': {
          const parent = container();
          const traitNode = node.childForFieldName('trait');
          const selfType = typeName(node.childForFieldName('type')) ?? '?';
          const traitName = traitNode ? typeName(traitNode) : null;
          const label = traitName ? `impl ${traitName} for ${selfType}` : `impl ${selfType}`;
          const symbol = add(node, label, 'impl', parent, { visibility: 'n/a', exported: null, fields: { selfType, traitName, traitPath: traitNode?.text ?? null } });
          symbol.selfType = parent.kind === 'namespace' ? `${parent.qualifiedName}.${selfType}` : selfType;
          symbol.qualifiedName = parent.kind === 'namespace' ? `${parent.qualifiedName}.${label}` : label;
          types.declareType(symbol.id, node);
          if (traitName) facts.heritage.push({ from: symbol.id, kind: 'implements', name: traitNode.text.slice(0, 120), line: lineOf(node), selfType });
          return;
        }
        case 'const_item': case 'static_item': {
          const parent = container();
          if (!['module', 'namespace', 'impl', 'trait'].includes(parent.kind)) return;
          const name = node.childForFieldName('name')?.text;
          if (name) types.values[add(node, name, parent.kind === 'impl' || parent.kind === 'trait' ? 'field' : 'variable', parent).id] = node.childForFieldName('type')?.text ?? '';
          return;
        }
        case 'macro_definition': {
          const name = node.childForFieldName('name')?.text;
          const exported = /#\[macro_export\]/.test(content.slice(Math.max(0, node.startIndex - 200), node.startIndex));
          if (name) add(node, `${name}!`, 'macro', container(), { visibility: exported ? 'public' : 'private', exported });
          return false;
        }
        case 'use_declaration': {
          const parent = container();
          for (const item of flattenUse(node.childForFieldName('argument'))) {
            facts.imports.push({ specifier: item.path.join('::'), kind: item.wildcard ? 'use-glob' : 'use', names: item.wildcard ? [{ imported: '*', local: '*' }] : [{ imported: item.path.at(-1), local: item.alias ?? item.path.at(-1) }], line: lineOf(node), scope: parent.modPath ?? [], visibility: visibilityOf(node) });
          }
          return false;
        }
        case 'extern_crate_declaration': {
          const parent = container();
          const name = node.childForFieldName('name')?.text;
          const alias = node.childForFieldName('alias')?.text;
          if (name && name !== 'self') facts.imports.push({ specifier: name, kind: 'extern-crate', names: [{ imported: name, local: alias ?? name }], line: lineOf(node), scope: parent.modPath ?? [], visibility: visibilityOf(node) });
          return false;
        }
        case 'call_expression': case 'macro_invocation': {
          const owner = container();
          const isMacro = node.type === 'macro_invocation';
          const fn = isMacro ? node.childForFieldName('macro') : node.childForFieldName('function');
          if (!fn) return;
          let member = null;
          let receiver = null;
          let target = fn;
          if (target.type === 'generic_function') target = target.childForFieldName('function') ?? target;
          if (target.type === 'field_expression') { member = target.childForFieldName('field')?.text; receiver = target.childForFieldName('value')?.text.replace(/\s+/g, '').slice(0, 80); }
          else if (target.type === 'scoped_identifier') { member = target.childForFieldName('name')?.text; receiver = target.childForFieldName('path')?.text.replace(/\s+/g, '').slice(0, 80) ?? null; }
          else member = target.text;
          const args = isMacro ? null : node.childForFieldName('arguments');
          facts.calls.push({
            from: owner.id, name: `${fn.text.replace(/\s+/g, '').slice(0, 120)}${isMacro ? '!' : ''}`, member: isMacro ? `${member}!` : member, receiver,
            receiverKind: target.type === 'field_expression' ? 'value' : target.type === 'scoped_identifier' ? 'path' : null, construct: false, macro: isMacro,
            line: lineOf(node) + (inMacro?.rows ?? 0), column: node.startPosition.column + 1 + (inMacro && node.startPosition.row === 0 ? inMacro.columns : 0), endLine: endLineOf(node) + (inMacro?.rows ?? 0),
            fx: target.type === 'field_expression' ? rustExpression(target.childForFieldName('value'), { functionId: functionIdOf(owner), offset }) : null,
            ...(fn.type === 'identifier' ? { local: [offset(fn), functionIdOf(owner)] } : {}),
            argCount: args ? namedChildren(args).filter(child => child.type !== 'line_comment' && child.type !== 'block_comment').length : 0, spread: false,
            consumption: consumptionOf(node), tryContext: 'none',
            resolution: RESOLUTION.UNRESOLVED, method: 'not-yet-resolved', evidence: EVIDENCE.HEURISTIC
          });
          // Functions passed by name: map(parse), Box::new(handler).
          if (args) for (const argument of namedChildren(args)) if (argument.type === 'identifier' || argument.type === 'scoped_identifier') facts.loads.push([owner.id, pathSegments(argument.text), lineOf(argument) + (inMacro?.rows ?? 0), argument.type === 'identifier' ? [offset(argument), functionIdOf(owner)] : null]);
          if (isMacro && (inMacro?.depth ?? 0) < 4) visitMacroArguments(node, owner, inMacro);
          return;
        }
      }
    };
    // Macro arguments are raw tokens to the grammar. Those that read as a list of
    // expressions are parsed as call arguments, with positions mapped back.
    const visitMacroArguments = (node, owner, outer) => {
      const tokens = namedChildren(node).find(child => child.type === 'token_tree');
      if (!tokens || tokens.text.length > 20000 || !tokens.text.includes('(', 1)) return;
      const prefix = 'fn m(){m(';
      withTree(parser, `${prefix}${tokens.text.slice(1, -1)});}`, tree => {
        const call = tree.rootNode.namedChild(0)?.childForFieldName('body')?.namedChild(0)?.namedChild(0);
        const args = call?.type === 'call_expression' ? call.childForFieldName('arguments') : null;
        if (!args || tree.rootNode.hasError) return;
        const context = {
          owner, depth: (outer?.depth ?? 0) + 1,
          offset: tokens.startIndex + 1 - prefix.length + (outer?.offset ?? 0),
          rows: tokens.startPosition.row + (outer?.rows ?? 0),
          columns: tokens.startPosition.column + 1 - prefix.length + (outer && tokens.startPosition.row === 0 ? outer.columns : 0)
        };
        for (const argument of namedChildren(args)) walk(argument, child => visitNode(child, context));
      });
    };
    walk(root, node => visitNode(node));
  });
  facts.types = { functions: types.functions, types: types.types, values: types.values, locals: types.locals };
  return facts;
}

// ---------------------------------------------------------------------------
// Crate/module layout and cross-file resolution.

/**
 * Assign every file a crate and module path by following `mod name;`
 * declarations from crate roots (src/lib.rs first, then binaries, tests,
 * examples, benches, build scripts). Files no declaration reaches become
 * roots of their own crate, which also covers manifests with custom
 * [[bin]]/[lib] paths.
 */
function crateLayout(localFacts, packages) {
  const paths = [...localFacts.keys()].sort();
  const fileSet = new Set(paths);
  const crates = (packages ?? []).filter(item => item.ecosystem === 'cargo' && item.name).map(item => ({ name: item.name.replace(/-/g, '_'), dir: item.dir }));
  const packageOf = filePath => crates.filter(item => item.dir === '' || filePath.startsWith(`${item.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0] ?? null;
  const fileModule = new Map();
  const childCandidates = (filePath, name, asRoot) => {
    const dir = path.posix.dirname(filePath);
    const childDir = asRoot || filePath.endsWith('/mod.rs') ? dir : `${dir}/${path.posix.basename(filePath, '.rs')}`;
    const prefix = childDir === '.' ? '' : `${childDir}/`;
    return [`${prefix}${name}.rs`, `${prefix}${name}/mod.rs`];
  };
  const visit = (filePath, crateKey, crateName, modPath, asRoot) => {
    if (fileModule.has(filePath)) return;
    fileModule.set(filePath, { crateKey, crateName, modPath, root: asRoot });
    for (const decl of localFacts.get(filePath).modDecls ?? []) {
      const target = childCandidates(filePath, decl.name, asRoot).find(candidate => fileSet.has(candidate));
      if (target) visit(target, crateKey, crateName, [...modPath, decl.name], false);
    }
  };
  for (const crate of crates) {
    const lib = `${crate.dir ? `${crate.dir}/` : ''}src/lib.rs`;
    if (fileSet.has(lib)) visit(lib, crate.name, crate.name, [], true);
  }
  const referenced = new Set();
  for (const filePath of paths) for (const decl of localFacts.get(filePath).modDecls ?? []) {
    for (const asRoot of [true, false]) for (const candidate of childCandidates(filePath, decl.name, asRoot)) referenced.add(candidate);
  }
  for (const crate of crates) {
    const prefix = crate.dir ? `${crate.dir}/` : '';
    const roots = paths.filter(filePath => filePath === `${prefix}src/main.rs` || filePath === `${prefix}build.rs`
      || new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:src/bin|tests|examples|benches)/[^/]+\\.rs$`).test(filePath));
    for (const root of roots) if (root.endsWith('src/main.rs') || !referenced.has(root)) visit(root, `${crate.name}#${root}`, crate.name, [], true);
  }
  // Remaining files: roots are those no `mod` declaration can point at.
  for (const pass of [true, false]) {
    for (const filePath of paths) {
      if (fileModule.has(filePath) || (pass && referenced.has(filePath))) continue;
      const crate = packageOf(filePath);
      visit(filePath, `${crate?.name ?? ''}#${filePath}`, crate?.name ?? null, [], true);
    }
  }
  return { crates, fileModule };
}

function resolveAll(localFacts, { packages } = {}) {
  const { crates, fileModule } = crateLayout(localFacts, packages);
  const crateNames = new Set(crates.map(item => item.name).filter(name => [...fileModule.values()].some(entry => entry.crateKey === name)));
  const out = new Map();
  const symbolsById = new Map();
  const items = new Map(); // crateKey \0 modPath \0 name → symbols
  const implsByType = new Map(); // crateKey \0 typeName → impl symbols
  const traitMembers = new Map(); // trait id → Map(name → symbol)
  const childrenOf = new Map();
  const modules = new Set(); // crateKey \0 modPath
  const usesByModule = new Map(); // crateKey \0 modPath → [{ local, segments, wildcard, fileModPath, scope, crateKey }]
  const key = (crate, modPath, name) => `${crate}\0${modPath.join('::')}\0${name}`;
  const moduleKey = (crate, modPath) => `${crate}\0${modPath.join('::')}`;
  for (const [filePath, facts] of localFacts) {
    const { crateKey, modPath: fileModPath } = fileModule.get(filePath);
    for (let length = 0; length <= fileModPath.length; length++) modules.add(moduleKey(crateKey, fileModPath.slice(0, length)));
    for (const symbol of facts.symbols) {
      symbolsById.set(symbol.id, symbol);
      if (!childrenOf.has(symbol.container)) childrenOf.set(symbol.container, []);
      childrenOf.get(symbol.container).push(symbol);
    }
    for (const symbol of facts.symbols) {
      const parent = symbolsById.get(symbol.container);
      if (symbol.kind === 'namespace') modules.add(moduleKey(crateKey, [...fileModPath, ...(symbol.modPath ?? [])]));
      if (!parent || !['module', 'namespace'].includes(parent.kind) || symbol.kind === 'impl' || symbol.kind === 'namespace') continue; // modules are looked up as modules
      const modPath = [...fileModPath, ...(parent.kind === 'namespace' ? (parent.modPath ?? []) : [])];
      const itemKey = key(crateKey, modPath, symbol.name);
      if (!items.has(itemKey)) items.set(itemKey, []);
      items.get(itemKey).push(symbol);
    }
    for (const symbol of facts.symbols) {
      if (symbol.kind === 'impl') {
        const typeKey = `${crateKey}\0${symbol.selfType.split('.').at(-1)}`;
        if (!implsByType.has(typeKey)) implsByType.set(typeKey, []);
        implsByType.get(typeKey).push(symbol);
      }
      if (symbol.kind === 'trait') traitMembers.set(symbol.id, new Map());
    }
    for (const item of facts.imports) {
      const scope = item.scope ?? [];
      const moduleId = moduleKey(crateKey, [...fileModPath, ...scope]);
      if (!usesByModule.has(moduleId)) usesByModule.set(moduleId, []);
      usesByModule.get(moduleId).push({ local: item.names[0].local, segments: item.specifier.split('::'), wildcard: item.kind === 'use-glob', fileModPath, scope, crateKey });
    }
  }
  for (const [traitId, members] of traitMembers) for (const child of childrenOf.get(traitId) ?? []) members.set(child.name, child);

  let lookupPath;
  /** Turn a path written in (crateKey, module) into an absolute one, or name the external crate. */
  const absolutize = (crateKey, fileModPath, scope, segments, depth = 0) => {
    // `::name::item` starts at a crate, whatever the module has in scope.
    if (segments[0] === '' || segments[0] === undefined) return crateNames.has(segments[1]) ? { crate: segments[1], segments: segments.slice(2) } : { external: segments[1] || '?' };
    const [first, ...rest] = segments;
    const base = [...fileModPath, ...scope];
    if (first === 'crate') return { crate: crateKey, segments: rest };
    if (first === 'self') return { crate: crateKey, segments: [...base, ...rest] };
    if (first === 'super') {
      let up = base.slice(0, -1);
      let remaining = rest;
      while (remaining[0] === 'super') { up = up.slice(0, -1); remaining = remaining.slice(1); }
      return { crate: crateKey, segments: [...up, ...remaining] };
    }
    // 2018+ paths: a bare first segment is an item/module in scope, else a crate.
    if (lookupPath(crateKey, [...base, first], depth + 1)) return { crate: crateKey, segments: [...base, ...segments] };
    if (crateNames.has(first)) return { crate: first, segments: rest };
    return { external: first };
  };
  lookupPath = (crateKey, segments, depth = 0) => {
    if (!segments.length) return modules.has(moduleKey(crateKey, [])) ? { kind: 'module', crate: crateKey, modPath: [] } : null;
    const prefix = segments.slice(0, -1);
    const name = segments.at(-1);
    const itemList = items.get(key(crateKey, prefix, name));
    if (itemList?.length === 1) return { kind: 'symbol', symbol: itemList[0] };
    if (itemList?.length > 1) return { kind: 'ambiguous', candidates: itemList };
    if (modules.has(moduleKey(crateKey, segments))) return { kind: 'module', crate: crateKey, modPath: segments };
    if (depth >= 6) return null;
    // The prefix may itself be a re-exported module (`pub use other_crate as m;`).
    if (prefix.length && !modules.has(moduleKey(crateKey, prefix))) {
      const head = lookupPath(crateKey, prefix, depth + 1);
      if (head?.kind === 'module' && (head.crate !== crateKey || head.modPath.join('::') !== prefix.join('::'))) return lookupPath(head.crate, [...head.modPath, name], depth + 1);
      if (head?.kind === 'external') return head;
      return null;
    }
    // Re-exports: `use` items of that module that bind `name`, then glob re-exports.
    const uses = usesByModule.get(moduleKey(crateKey, prefix)) ?? [];
    for (const use of uses) {
      if (use.wildcard || use.local !== name) continue;
      const target = absolutize(use.crateKey, use.fileModPath, use.scope, use.segments, depth + 1);
      if (target.external) return { kind: 'external', crate: target.external };
      const found = lookupPath(target.crate, target.segments, depth + 1);
      if (found) return { ...found, reexported: true };
    }
    for (const use of uses) {
      if (!use.wildcard) continue;
      const target = absolutize(use.crateKey, use.fileModPath, use.scope, use.segments, depth + 1);
      if (target.external) continue;
      const found = lookupPath(target.crate, [...target.segments, name], depth + 1);
      if (found && found.kind !== 'external') return { ...found, reexported: true };
    }
    return null;
  };
  const fileOfModule = new Map();
  for (const [filePath, entry] of fileModule) fileOfModule.set(moduleKey(entry.crateKey, entry.modPath), filePath);

  const perFile = new Map(); // file → { facts, resolveName, resolvePath }
  for (const [filePath, local] of localFacts) {
    const layout = fileModule.get(filePath);
    const crateKey = layout.crateKey;
    const { loads, types: _types, ...shared } = local;
    const facts = { ...shared, imports: [], calls: [], uses: [], heritage: [] };
    const bindings = new Map(); // scope string → Map(local → binding)
    const absolutizeHere = (segments, scope) => absolutize(crateKey, layout.modPath, scope, segments);
    for (const item of local.imports) {
      const scope = item.scope ?? [];
      const target = absolutizeHere(item.specifier.split('::'), scope);
      const resolved = target.external ? null : lookupPath(target.crate, target.segments);
      const resolvedFile = resolved?.kind === 'symbol' ? resolved.symbol.file : resolved?.kind === 'module' ? fileOfModule.get(moduleKey(resolved.crate, resolved.modPath)) ?? null : null;
      const external = target.external ?? (resolved?.kind === 'external' ? resolved.crate : null);
      facts.imports.push({ ...item, resolvedFile, resolution: external ? RESOLUTION.EXTERNAL : resolved?.kind === 'ambiguous' ? RESOLUTION.AMBIGUOUS : resolved ? RESOLUTION.RESOLVED : RESOLUTION.UNRESOLVED, resolutionMethod: external ? `rust-external-crate:${external}` : resolved?.reexported ? 'rust-use-path-via-reexport' : 'rust-use-path' });
      if (item.kind === 'use-glob') continue;
      const scopeKey = scope.join('::');
      if (!bindings.has(scopeKey)) bindings.set(scopeKey, new Map());
      bindings.get(scopeKey).set(item.names[0].local, external ? { kind: 'external', crate: external } : resolved ?? { kind: 'unresolved' });
    }
    const resolveName = (name, scope) => {
      const fromUse = bindings.get(scope.join('::'))?.get(name);
      if (fromUse) return { ...fromUse, method: 'rust-use-binding' };
      const own = lookupPath(crateKey, [...layout.modPath, ...scope, name]);
      if (own) return { ...own, method: 'rust-module-item' };
      return null;
    };
    const resolvePath = (segments, scope) => {
      const names = new Set(bindings.get(scope.join('::'))?.keys());
      if (segments.length === 1 && !['super', 'self', 'crate'].includes(segments[0])) return resolveName(segments[0], scope);
      if (names.has(segments[0])) { // use a::b; b::c
        const head = bindings.get(scope.join('::')).get(segments[0]);
        if (head.kind === 'module') return lookupPath(head.crate, [...head.modPath, ...segments.slice(1)]);
        if (head.kind === 'external') return head;
      }
      const absolute = absolutizeHere(segments, scope);
      return absolute.external ? { kind: 'external' } : lookupPath(absolute.crate, absolute.segments);
    };
    perFile.set(filePath, { facts, resolveName, resolvePath, absolutizeHere });
  }

  const scopeOf = symbol => {
    for (let current = symbol; current; current = symbolsById.get(current.container)) if (current.kind === 'namespace') return current.modPath ?? [];
    return [];
  };
  const implOf = symbol => { for (let current = symbol; current; current = symbolsById.get(current.container)) if (current.kind === 'impl' || current.kind === 'trait') return current; return null; };
  const methodsOfType = (crate, type, name) => {
    const found = [];
    for (const impl of implsByType.get(`${crate}\0${type}`) ?? []) for (const child of childrenOf.get(impl.id) ?? []) if (child.name === name) found.push(child);
    return found;
  };
  // Impl blocks by the type they are written for, resolved in their own module.
  const implsOfSymbol = new Map();
  for (const impls of implsByType.values()) for (const impl of impls) {
    const text = localFacts.get(impl.file).types.types[impl.id]?.self ?? '';
    const target = perFile.get(impl.file).resolvePath(pathSegments(text.replace(/^&\s*(?:'\w+\s+)?(?:mut\s+)?/, '')), scopeOf(impl));
    if (target?.kind !== 'symbol') continue;
    if (!implsOfSymbol.has(target.symbol.id)) implsOfSymbol.set(target.symbol.id, []);
    implsOfSymbol.get(target.symbol.id).push(impl);
  }
  const traitOf = impl => {
    const target = impl.traitPath ? perFile.get(impl.file).resolvePath(pathSegments(impl.traitPath), scopeOf(impl)) : null;
    return target?.kind === 'symbol' && target.symbol.kind === 'trait' ? target.symbol : null;
  };
  /** Methods a type offers: its own impls first, then trait impls, then default methods of those traits. */
  const findMethod = (type, name) => {
    if (type.kind === 'trait') {
      const seen = new Set();
      const queue = [type];
      while (queue.length) {
        const trait = queue.shift();
        if (seen.has(trait.id)) continue;
        seen.add(trait.id);
        const member = traitMembers.get(trait.id)?.get(name);
        if (member) return [member];
      }
      return [];
    }
    const impls = implsOfSymbol.get(type.id) ?? [];
    const members = list => list.flatMap(impl => (childrenOf.get(impl.id) ?? []).filter(child => child.name === name && FUNCTIONS.has(child.kind)));
    const own = members(impls.filter(impl => !impl.traitName));
    if (own.length) return own;
    const viaTrait = members(impls.filter(impl => impl.traitName));
    if (viaTrait.length) return viaTrait;
    return impls.map(impl => traitMembers.get(traitOf(impl)?.id)?.get(name)).filter(Boolean).slice(0, 1);
  };
  const evaluator = new RustTypeEvaluator({
    typesOf: file => localFacts.get(file)?.types, symbolsById, scopeOf, implOf, findMethod, implsOf: id => implsOfSymbol.get(id) ?? [],
    resolvePath: (file, scope, segments) => perFile.get(file).resolvePath(segments, scope)
  });

  /** A function item declared inside an enclosing function body. */
  const nestedFunction = (owner, name) => {
    for (let scope = owner; scope && FUNCTIONS.has(scope.kind); scope = symbolsById.get(scope.container)) {
      const found = (childrenOf.get(scope.id) ?? []).filter(child => child.name === name && child.kind === 'function');
      if (found.length === 1) return { kind: 'symbol', symbol: found[0], method: 'rust-enclosing-scope-definition' };
    }
    return null;
  };

  for (const [filePath, local] of localFacts) {
    const { facts, resolveName, resolvePath, absolutizeHere } = perFile.get(filePath);
    const crateKey = fileModule.get(filePath).crateKey;
    const absolutize_ = absolutizeHere;
    for (const edge of local.heritage) {
      const impl = symbolsById.get(edge.from);
      const segments = edge.name.replace(/<.*$/s, '').split('::');
      const target = segments.length === 1 ? resolveName(segments[0], scopeOf(impl)) : (() => { const absolute = absolutize_(segments, scopeOf(impl)); return absolute.external ? { kind: 'external' } : lookupPath(absolute.crate, absolute.segments); })();
      const to = target?.kind === 'symbol' && target.symbol.kind === 'trait' ? target.symbol.id : null;
      facts.heritage.push({ ...edge, to, resolution: to ? RESOLUTION.RESOLVED : target?.kind === 'external' ? RESOLUTION.EXTERNAL : RESOLUTION.UNRESOLVED, method: to ? 'rust-trait-path' : 'rust-trait-not-in-snapshot', evidence: EVIDENCE.HEURISTIC });
    }
    for (const call of local.calls) {
      let result = { resolution: RESOLUTION.UNRESOLVED, method: 'rust-no-visible-binding' };
      const owner = symbolsById.get(call.from);
      const scope = scopeOf(owner);
      const { fx, local: position, ...site } = call;
      const pick = (list, method) => list.length === 1 ? { to: list[0].id, resolution: RESOLUTION.RESOLVED, method } : list.length > 1 ? { to: null, candidates: list.map(item => item.id), resolution: RESOLUTION.AMBIGUOUS, method } : null;
      if (call.macro) {
        const target = resolveName(call.member, scope);
        result = target?.kind === 'symbol' ? { to: target.symbol.id, resolution: RESOLUTION.RESOLVED, method: 'rust-macro-rules' } : { resolution: RESOLUTION.EXTERNAL, method: 'rust-macro-not-in-snapshot' };
      } else if (!call.receiverKind && position && evaluator.local(call.member, position[0], position[1], filePath)) {
        result = { resolution: RESOLUTION.UNRESOLVED, method: 'rust-local-binding' };
      } else if (!call.receiverKind) {
        const target = nestedFunction(owner, call.member) ?? resolveName(call.member, scope);
        if (target?.kind === 'symbol') result = { to: target.symbol.id, resolution: RESOLUTION.RESOLVED, method: target.method };
        else if (target?.kind === 'ambiguous') result = pick(target.candidates, target.method);
        else if (target?.kind === 'external') result = { resolution: RESOLUTION.EXTERNAL, method: 'rust-external-crate' };
        else if (!target && PRELUDE.has(call.member)) result = { resolution: RESOLUTION.EXTERNAL, method: 'rust-prelude' };
      } else if (call.receiverKind === 'path') {
        const segments = call.receiver.replace(/<[^>]*>/g, '').split('::').filter(Boolean);
        if (segments.length === 1 && (segments[0] === 'Self' || segments[0] === 'self')) {
          const impl = implOf(owner);
          const typeName_ = impl?.kind === 'impl' ? impl.selfType.split('.').at(-1) : null;
          result = (typeName_ && pick(methodsOfType(crateKey, typeName_, call.member), 'rust-self-associated')) ?? result;
        } else {
          const head = segments.length === 1 && PRELUDE.has(segments[0]) && !resolveName(segments[0], scope) ? { kind: 'external' } : resolvePath(segments, scope);
          if (head?.kind === 'external') result = { resolution: RESOLUTION.EXTERNAL, method: 'rust-external-path' };
          else if (head?.kind === 'module') {
            const item = lookupPath(head.crate, [...head.modPath, call.member]);
            result = item?.kind === 'symbol' ? { to: item.symbol.id, resolution: RESOLUTION.RESOLVED, method: 'rust-module-path' } : item?.kind === 'ambiguous' ? pick(item.candidates, 'rust-module-path') : result;
          } else if (head?.kind === 'symbol' && ['struct', 'enum', 'type'].includes(head.symbol.kind)) {
            const crateOfType = fileModule.get(head.symbol.file);
            result = pick(methodsOfType(crateOfType.crateKey, head.symbol.name, call.member), 'rust-associated-function') ?? { resolution: RESOLUTION.UNRESOLVED, method: 'rust-associated-item-not-found (derive/trait/macro-generated?)' };
          } else if (head?.kind === 'symbol' && head.symbol.kind === 'trait') {
            const member = traitMembers.get(head.symbol.id)?.get(call.member);
            if (member) result = { to: member.id, resolution: RESOLUTION.RESOLVED, method: 'rust-trait-path-call', dispatch: 'implementations are possible targets' };
          }
        }
      } else if (call.receiverKind === 'value' && call.receiver === 'self') {
        const impl = implOf(owner);
        if (impl?.kind === 'impl') {
          const typeName_ = impl.selfType.split('.').at(-1);
          let found = methodsOfType(crateKey, typeName_, call.member);
          if (!found.length) {
            // Default methods of traits implemented for this type.
            for (const other of implsByType.get(`${crateKey}\0${typeName_}`) ?? []) {
              const edge = (localFacts.get(other.file)?.heritage ?? []).find(item => item.from === other.id);
              if (!edge) continue;
              const traitTarget = resolveName(edge.name.replace(/<.*$/s, '').split('::').at(-1), scopeOf(other));
              const member = traitTarget?.kind === 'symbol' ? traitMembers.get(traitTarget.symbol.id)?.get(call.member) : null;
              if (member) found.push(member);
            }
          }
          result = pick(found, 'rust-self-method') ?? { resolution: RESOLUTION.UNRESOLVED, method: 'rust-self-method-not-found (field closure, deref or macro-generated?)' };
        } else if (impl?.kind === 'trait') {
          const member = traitMembers.get(impl.id)?.get(call.member);
          if (member) result = { to: member.id, resolution: RESOLUTION.RESOLVED, method: 'rust-trait-self-method', dispatch: 'implementations are possible targets' };
        }
      }
      if (fx && result.resolution === RESOLUTION.UNRESOLVED) {
        const found = evaluator.method(evaluator.evaluate(fx, owner), call.member);
        if (found?.symbols) result = { ...pick(found.symbols, 'rust-declared-type'), ...(found.receiver.symbol.kind === 'trait' ? { dispatch: 'implementations are possible targets' } : {}) };
        else if (found?.external) result = { resolution: RESOLUTION.EXTERNAL, method: 'rust-external-type' };
      } else if (call.receiverKind === 'path' && result.resolution === RESOLUTION.UNRESOLVED) {
        const type = evaluator.type({ head: pathSegments(call.receiver), args: [] }, owner);
        const found = evaluator.method(type, call.member);
        if (found?.symbols) result = pick(found.symbols, 'rust-declared-type');
      }
      facts.calls.push({ ...site, ...result, evidence: EVIDENCE.HEURISTIC });
    }
    for (const [from, segments, line, position] of local.loads ?? []) {
      if (position && evaluator.local(segments[0], position[0], position[1], filePath)) continue;
      const owner = symbolsById.get(from);
      const target = perFile.get(filePath).resolvePath(segments, scopeOf(owner));
      const to = target?.kind === 'symbol' && target.symbol.kind === 'function' ? target.symbol
        : segments.length > 1 && !target ? evaluator.method(evaluator.type({ head: segments.slice(0, -1), args: [] }, owner), segments.at(-1))?.symbols?.[0] : null;
      if (to && to.id !== from) facts.uses.push({ from, to: to.id, line, kind: 'ref', method: 'rust-path', evidence: EVIDENCE.HEURISTIC });
    }
    out.set(filePath, facts);
  }
  return out;
}

const rustAdapter = {
  id: 'rust-tree-sitter',
  version: '1.1.1',
  languages: [LANGUAGE],
  extensions: ['.rs'],
  capabilities: {
    symbols: LEVEL.SYNTACTIC, imports: LEVEL.SYNTACTIC, 'call-sites': LEVEL.SYNTACTIC, 'call-resolution': LEVEL.HEURISTIC,
    references: LEVEL.HEURISTIC, 'type-hierarchy': LEVEL.HEURISTIC, 'dynamic-dispatch': LEVEL.HEURISTIC,
    'type-resolution': LEVEL.HEURISTIC, 'data-flow': LEVEL.NONE, 'control-flow': LEVEL.NONE
  },
  limitations: [
    'Receiver types are read from declared types and a small model of std wrappers; associated types, conversions through From/Into and values returned by closures stay unresolved (rust-analyzer would be needed).',
    'Module paths are derived from file layout; #[path] attributes, cfg-gated modules and items generated by macros or derives are not modelled.',
    'Trait method calls resolve to the trait declaration; implementations are reported as possible dispatch targets.',
    'Macro invocations are recorded as call sites and calls written in expression arguments are read; expansions are not analyzed.',
    'Source-to-effect (taint) analysis is not available for Rust.'
  ],
  async available() {
    try { parser = await loadGrammar('tree-sitter-rust', 'tree-sitter-rust.wasm'); return { ok: true }; }
    catch (error) { return { ok: false, reason: `Tree-sitter Rust grammar unavailable (optional dependencies web-tree-sitter and tree-sitter-rust): ${error.message}` }; }
  },
  extractFile(filePath, content) {
    if (!parser) throw new Error('rust adapter used before available()');
    return extract(filePath, content, this);
  },
  resolveAll
};

export default rustAdapter;
