/**
 * Python adapter (Tree-sitter, syntactic).
 *
 * Extracts modules, classes, functions/methods (including nested functions),
 * class and module-level assignments, imports, call sites and base classes.
 * Cross-file resolution follows only visible bindings:
 *   - `import a.b as c` / `from .x import y` resolved to project files by
 *     dotted path (package roots inferred from file layout),
 *   - calls to names defined in the module or bound by imports,
 *   - `module_alias.func()`, `ClassName.method()`, `self.method()` /
 *     `cls.method()` / `super().method()` through the enclosing class and its
 *     project base classes,
 *   - `obj.method()` when the type of `obj` is evident: an annotation, a
 *     constructor call, a declared or evident return type, or an attribute
 *     assigned on `self` (python-types.mjs).
 * A parameter or local variable hides a module-level name, as in Python.
 * Everything else (calls on objects of unknown type, decorators that replace
 * functions, monkey patching, getattr) stays unresolved.
 * All resolved relationships are labelled heuristic-inference: Python
 * bindings can be rebound at run time and nothing here checks types.
 */
import path from 'node:path';
import { EVIDENCE, LEVEL, RESOLUTION, emptyFacts, makeOrdinalCounter, moduleSymbolId, normalizeSignature, symbolId, textHash } from './contract.mjs';
import { endLineOf, lineOf, loadGrammar, namedChildren, spanOfNode, walk, withTree } from './treesitter.mjs';
import { ScopeCollector, TypeEvaluator, expressionOf, rootName } from './python-types.mjs';

const LANGUAGE = 'python';
const BUILTINS = new Set('abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex delattr dict dir divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash help hex id input int isinstance issubclass iter len list locals map max memoryview min next object oct open ord pow print property range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip __import__ NotImplementedError ValueError TypeError KeyError IndexError RuntimeError Exception BaseException AttributeError OSError IOError StopIteration AssertionError LookupError ImportError PermissionError FileNotFoundError TimeoutError'.split(' '));
let parser = null;
const CALLABLES = new Set(['function', 'method', 'constructor', 'getter', 'setter']);
const PROPERTY_DECORATORS = /^(?:(?:functools\.)?cached_property|property|(?:abc\.)?abstractproperty|\w+\.getter)$/;
const BINDING_NODES = new Set(['assignment', 'augmented_assignment', 'named_expression', 'for_statement', 'for_in_clause', 'as_pattern', 'global_statement', 'nonlocal_statement', 'return_statement', 'yield']);
const VALUE_PARENTS = new Set(['argument_list', 'list', 'tuple', 'set', 'return_statement', 'expression_list', 'conditional_expression', 'boolean_operator']);

/** What these return may well hold objects of the project (deque.popleft, dict.get, copy): unknown rather than external. */
const CONTAINER_MODULES = /^(?:builtins|collections|copy|contextlib|functools|itertools|operator|typing|weakref|queue|heapq|contextvars)(?:\.|$)/;
const isFixture = symbol => symbol?.kind === 'function' && (symbol.decorators ?? []).some(decorator => /^(?:pytest\.|pytest_asyncio\.)?fixture$/.test(decorator.name));

/** How a name or attribute is used, when it is not a call: 'value', 'decorator', 'read', 'write', or null to ignore it. */
function loadContext(node) {
  const parent = node.parent;
  if (!parent) return null;
  const field = name => parent.childForFieldName(name)?.id === node.id;
  switch (parent.type) {
    case 'call': return null; // the callee: recorded as a call
    case 'attribute': return node.type === 'attribute' && field('object') ? 'read' : null;
    case 'decorator': return 'decorator';
    case 'keyword_argument': return field('value') ? 'value' : null;
    case 'pair': return field('value') ? 'value' : 'read';
    case 'default_parameter': case 'typed_default_parameter': return field('value') ? 'value' : null;
    case 'assignment': return field('left') ? 'write' : field('right') ? 'value' : null;
    case 'augmented_assignment': return field('left') ? 'write' : 'value';
    case 'dotted_name': case 'aliased_import': case 'import_from_statement': case 'import_statement': case 'type': case 'parameters': case 'typed_parameter': case 'global_statement': case 'nonlocal_statement': case 'function_definition': case 'class_definition': return null;
    default: return VALUE_PARENTS.has(parent.type) ? 'value' : 'read';
  }
}

function paramsOf(parametersNode, isMethod, decorators) {
  const names = [];
  let min = 0;
  let max = 0;
  let variadic = false;
  let positionalIndex = 0;
  const dropFirst = isMethod && !decorators.includes('staticmethod');
  for (const child of parametersNode ? namedChildren(parametersNode) : []) {
    let name = null;
    let hasDefault = false;
    switch (child.type) {
      case 'identifier': name = child.text; break;
      case 'typed_parameter': name = namedChildren(child)[0]?.text ?? null; break;
      case 'default_parameter': case 'typed_default_parameter': name = child.childForFieldName('name')?.text ?? null; hasDefault = true; break;
      case 'list_splat_pattern': case 'dictionary_splat_pattern': variadic = true; name = child.text; break;
      default: continue; // keyword_separator, positional_separator
    }
    if (positionalIndex++ === 0 && dropFirst && (name === 'self' || name === 'cls')) continue;
    names.push(name);
    if (child.type === 'list_splat_pattern' || child.type === 'dictionary_splat_pattern') continue;
    max++;
    if (!hasDefault) min++;
  }
  return { min, max: variadic ? null : max, names };
}

function consumptionOf(node) {
  let parent = node.parent;
  if (!parent) return 'other';
  if (parent.type === 'await') return 'await';
  if (parent.type === 'attribute' && parent.childForFieldName('object')?.id === node.id) return 'chained';
  if (parent.type === 'return_statement') return 'return';
  if (parent.type === 'expression_statement') return 'statement';
  if (parent.type === 'assignment' || parent.type === 'augmented_assignment') return 'assigned';
  if (parent.type === 'argument_list' || parent.type === 'keyword_argument') return 'argument';
  if (['if_statement', 'while_statement', 'elif_clause', 'conditional_expression', 'boolean_operator', 'not_operator'].includes(parent.type)) return 'condition';
  return 'other';
}

function tryContextOf(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (['function_definition', 'class_definition', 'lambda'].includes(current.type)) return 'none';
    if (current.type === 'except_clause' || current.type === 'except_group_clause') return 'in-catch';
    if (current.type === 'block' && current.parent?.type === 'try_statement' && current.parent.childForFieldName('body')?.id === current.id) {
      const clauses = namedChildren(current.parent).map(child => child.type);
      return clauses.some(type => type === 'except_clause' || type === 'except_group_clause') ? 'try-catch' : clauses.includes('finally_clause') ? 'try-finally' : 'none';
    }
  }
  return 'none';
}

function decoratorNames(definitionNode) {
  const parent = definitionNode.parent;
  if (parent?.type !== 'decorated_definition') return [];
  return namedChildren(parent).filter(child => child.type === 'decorator').map(child => {
    const expression = namedChildren(child)[0];
    const target = expression?.type === 'call' ? expression.childForFieldName('function') : expression;
    return { name: target?.text ?? child.text.slice(1), args: expression?.type === 'call' ? expression.childForFieldName('arguments')?.text.slice(0, 160) : null };
  });
}

/** Whether a non-overload definition of `name` follows in the same block. */
function hasImplementation(node, name) {
  for (let sibling = node.parent.nextNamedSibling; sibling; sibling = sibling.nextNamedSibling) {
    const definition = sibling.type === 'decorated_definition' ? sibling.childForFieldName('definition') : sibling;
    if (definition?.type === 'function_definition' && definition.childForFieldName('name')?.text === name && !decoratorNames(definition).some(item => /(?:^|\.)overload$/.test(item.name))) return true;
  }
  return false;
}

function signatureOf(node, content) {
  const body = node.childForFieldName('body');
  const end = body ? body.startIndex : node.endIndex;
  return normalizeSignature(content.slice(node.startIndex, end).replace(/:\s*$/, ''));
}

/** In `if TYPE_CHECKING:` (not its else branch): the definition that annotations refer to. */
function underTypeChecking(node) {
  for (let current = node; current.parent; current = current.parent) {
    if (current.parent.type === 'if_statement') return /(?:^|\.)TYPE_CHECKING$/.test(current.parent.childForFieldName('condition')?.text ?? '') && current.parent.childForFieldName('consequence')?.id === current.id;
    if (['function_definition', 'class_definition'].includes(current.parent.type)) return false;
  }
  return false;
}

function readAll(moduleNode) {
  // __all__ = ['a', 'b'] at module level: the declared public interface.
  for (const statement of namedChildren(moduleNode)) {
    const assignment = statement.type === 'expression_statement' ? namedChildren(statement)[0] : null;
    if (assignment?.type !== 'assignment' || assignment.childForFieldName('left')?.text !== '__all__') continue;
    const right = assignment.childForFieldName('right');
    if (!right || !['list', 'tuple'].includes(right.type)) return null;
    return new Set(namedChildren(right).filter(child => child.type === 'string').map(child => child.text.replace(/^[rbuf]*['"]{1,3}|['"]{1,3}$/gi, '')));
  }
  return null;
}

function extract(filePath, content, adapter) {
  const facts = emptyFacts(filePath, LANGUAGE, null, adapter);
  const scopes = new ScopeCollector();
  facts.loads = [];
  withTree(parser, content, tree => {
    const root = tree.rootNode;
    const nextOrdinal = makeOrdinalCounter();
    const exportedNames = readAll(root);
    const moduleSymbol = {
      id: moduleSymbolId(LANGUAGE, filePath), name: path.posix.basename(filePath), qualifiedName: '<module>', kind: 'module', language: LANGUAGE, file: filePath,
      startLine: 1, startColumn: 1, endLine: endLineOf(root), endColumn: 1, container: null, exported: null, signature: '', bodyHash: textHash(content),
      exportBasis: exportedNames ? '__all__' : 'underscore-convention'
    };
    facts.symbols.push(moduleSymbol);
    const ownerOf = new Map([[root.id, moduleSymbol]]);
    const add = (node, name, kind, container, extra = {}) => {
      const qualifiedName = container.kind === 'module' ? name : `${container.qualifiedName}.${name}`;
      const isTopLevel = container.kind === 'module';
      const exported = isTopLevel ? (exportedNames ? exportedNames.has(name) : !name.startsWith('_')) : (container.exported === true && !name.startsWith('_')) || (name.startsWith('__') && name.endsWith('__') && container.exported === true);
      const outer = node.parent?.type === 'decorated_definition' ? node.parent : node;
      const symbol = {
        id: symbolId(LANGUAGE, filePath, qualifiedName, kind, nextOrdinal(qualifiedName, kind)), name, qualifiedName, kind, language: LANGUAGE, file: filePath,
        ...spanOfNode(outer), container: container.id, exported, visibility: name.startsWith('__') && !name.endsWith('__') ? 'private' : name.startsWith('_') && !name.endsWith('__') ? 'protected-convention' : 'public',
        bodyHash: textHash(outer.text), ...(isTopLevel && underTypeChecking(outer) ? { typeChecking: true } : {}), ...extra
      };
      facts.symbols.push(symbol);
      symbolsById.set(symbol.id, symbol);
      ownerOf.set(node.id, symbol);
      return symbol;
    };
    const containerFor = node => {
      for (let current = node.parent; current; current = current.parent) if (ownerOf.has(current.id)) return ownerOf.get(current.id);
      return moduleSymbol;
    };

    const symbolsById = new Map();
    /** Innermost function and class around a node, for name binding. */
    const whereIs = node => {
      const inner = containerFor(node);
      let scope = inner;
      while (scope && scope.kind !== 'module' && scope.kind !== 'class' && !CALLABLES.has(scope.kind)) scope = symbolsById.get(scope.container);
      const isFunction = scope && CALLABLES.has(scope.kind);
      let method = isFunction ? scope : null;
      while (method && symbolsById.get(method.container)?.kind !== 'class') method = CALLABLES.has(symbolsById.get(method.container)?.kind) ? symbolsById.get(method.container) : null;
      return { scopeId: isFunction ? scope.id : null, classId: scope?.kind === 'class' ? scope.id : null, selfClass: method?.container ?? null, selfName: method ? scopes.functionScope(method.id).first ?? null : null };
    };
    const load = (node, context) => {
      const expr = expressionOf(node);
      if (expr && facts.loads.length < 20000) facts.loads.push([containerFor(node).id, expr, lineOf(node), context]);
    };

    walk(root, node => {
      if (BINDING_NODES.has(node.type)) scopes.visit(node, whereIs(node));
      if (node.type === 'attribute' || node.type === 'identifier') {
        const context = loadContext(node);
        if (context && (node.type === 'attribute' || context === 'value' || context === 'decorator')) load(node, context);
      }
      switch (node.type) {
        case 'class_definition': {
          const container = containerFor(node);
          const name = node.childForFieldName('name')?.text;
          if (!name) return;
          const decorators = decoratorNames(node);
          const symbol = add(node, name, 'class', container, { signature: signatureOf(node, content), decorators });
          for (const base of namedChildren(node.childForFieldName('superclasses') ?? { namedChildCount: 0 })) {
            if (base.type === 'keyword_argument') continue;
            facts.heritage.push({ from: symbol.id, kind: 'extends', name: base.text.slice(0, 120), line: lineOf(base), expr: expressionOf(base.type === 'subscript' ? base.childForFieldName('value') : base) });
          }
          return;
        }
        case 'function_definition': {
          const container = containerFor(node);
          const name = node.childForFieldName('name')?.text;
          if (!name) return;
          const decorators = decoratorNames(node);
          const decoratorList = decorators.map(item => item.name);
          const isMethod = container.kind === 'class';
          // `@overload` stubs describe the implementation that follows; they are not functions of their own.
          if (decoratorList.some(item => /(?:^|\.)overload$/.test(item)) && hasImplementation(node, name)) return false;
          const kind = !isMethod ? 'function' : name === '__init__' ? 'constructor' : decoratorList.some(item => PROPERTY_DECORATORS.test(item)) ? 'getter' : decoratorList.some(item => /\.setter$/.test(item)) ? 'setter' : 'method';
          const symbol = add(node, name, kind, container, {
            signature: signatureOf(node, content), params: paramsOf(node.childForFieldName('parameters'), isMethod, decoratorList),
            async: node.children.some(child => child.type === 'async'), static: decoratorList.includes('staticmethod'), ...(decorators.length ? { decorators } : {})
          });
          scopes.declareFunction(symbol.id, node);
          return;
        }
        case 'expression_statement': {
          const container = containerFor(node);
          if (container.kind !== 'module' && container.kind !== 'class') return;
          const assignment = namedChildren(node)[0];
          if (assignment?.type !== 'assignment') return;
          const left = assignment.childForFieldName('left');
          if (left?.type !== 'identifier' || left.text === '__all__') return;
          if (!ownerOf.has(node.id)) add(node, left.text, container.kind === 'class' ? 'field' : 'variable', container, { signature: normalizeSignature(node.text, 160) });
          return;
        }
        case 'import_statement': {
          const { scopeId } = whereIs(node);
          for (const item of namedChildren(node)) {
            const dotted = item.type === 'aliased_import' ? item.childForFieldName('name')?.text : item.text;
            const alias = item.type === 'aliased_import' ? item.childForFieldName('alias')?.text : null;
            // `import a.b` binds `a`; `import a.b as c` binds `c` to a.b.
            const record = { specifier: dotted, kind: 'import', names: [{ imported: '<module>', local: alias ?? dotted.split('.')[0], path: alias ? dotted : dotted.split('.')[0] }], line: lineOf(node), ...(scopeId ? { scope: scopeId } : {}) };
            facts.imports.push(record);
            scopes.bindImport(scopeId, record.names[0].local, { specifier: dotted, kind: 'import', name: record.names[0] });
          }
          return false;
        }
        case 'import_from_statement': {
          const moduleNode = node.childForFieldName('module_name');
          const specifier = moduleNode?.text ?? '';
          const names = [];
          for (let index = 0; index < node.namedChildCount; index++) {
            const child = node.namedChild(index);
            if (child.id === moduleNode?.id) continue;
            if (child.type === 'wildcard_import') names.push({ imported: '*', local: '*' });
            else if (child.type === 'aliased_import') names.push({ imported: child.childForFieldName('name')?.text, local: child.childForFieldName('alias')?.text });
            else if (child.type === 'dotted_name') names.push({ imported: child.text, local: child.text });
          }
          const { scopeId } = whereIs(node);
          facts.imports.push({ specifier, kind: 'from-import', names, line: lineOf(node), ...(scopeId ? { scope: scopeId } : {}) });
          for (const name of names) if (name.local && name.local !== '*') scopes.bindImport(scopeId, name.local, { specifier, kind: 'from-import', name });
          return false;
        }
        case 'call': {
          const fn = node.childForFieldName('function');
          if (!fn) return;
          const args = node.childForFieldName('arguments');
          const argNodes = args ? namedChildren(args) : [];
          const owner = containerFor(node);
          const isAttribute = fn.type === 'attribute';
          facts.calls.push({
            from: owner.id, name: fn.text.replace(/\s+/g, '').slice(0, 120), member: isAttribute ? fn.childForFieldName('attribute')?.text : fn.type === 'identifier' ? fn.text : null,
            receiver: isAttribute ? fn.childForFieldName('object')?.text.replace(/\s+/g, '').slice(0, 80) : null, construct: false,
            line: lineOf(node), column: node.startPosition.column + 1, endLine: endLineOf(node),
            argCount: argNodes.filter(arg => !['list_splat', 'dictionary_splat', 'comment'].includes(arg.type)).length,
            fx: expressionOf(fn),
            spread: argNodes.some(arg => arg.type === 'list_splat' || arg.type === 'dictionary_splat'),
            consumption: consumptionOf(node), tryContext: tryContextOf(node),
            resolution: RESOLUTION.UNRESOLVED, method: 'not-yet-resolved', evidence: EVIDENCE.HEURISTIC
          });
          return;
        }
      }
    });
  });
  facts.scopes = scopes.toJSON();
  return facts;
}

// ---------------------------------------------------------------------------
// Cross-file resolution (bindings only).

function moduleNamesFor(filePath) {
  // `src/pkg/mod.py` → ['src.pkg.mod', 'pkg.mod', 'mod']; `pkg/__init__.py` → ['pkg'].
  const parts = filePath.replace(/\.pyi?$/, '').split('/');
  if (parts.at(-1) === '__init__') parts.pop();
  const names = [];
  for (let start = 0; start < parts.length; start++) names.push(parts.slice(start).join('.'));
  return names;
}

function buildModuleTable(paths) {
  const table = new Map();
  for (const filePath of paths) {
    const parts = filePath.split('/');
    moduleNamesFor(filePath).forEach((name, depth) => {
      if (!name) return;
      if (!table.has(name)) table.set(name, []);
      table.get(name).push({ file: filePath, depth, prefix: parts.slice(0, depth).join('/') });
    });
  }
  return table;
}

const KNOWN_ROOTS = /^(?:|src|lib|python|pysrc)$/;
let projectDirs = new Set();

function resolveModule(specifier, fromFile, table, fileSet) {
  if (specifier.startsWith('.')) {
    const dots = /^\.+/.exec(specifier)[0].length;
    let dir = path.posix.dirname(fromFile);
    for (let level = 1; level < dots; level++) dir = path.posix.dirname(dir);
    const rest = specifier.slice(dots).split('.').filter(Boolean).join('/');
    const base = rest ? (dir === '.' ? rest : `${dir}/${rest}`) : dir;
    for (const candidate of [`${base}.py`, `${base}/__init__.py`, `${base}.pyi`, `${base}/__init__.pyi`]) {
      if (fileSet.has(candidate)) return { file: candidate, resolution: RESOLUTION.RESOLVED, method: 'python-relative-import' };
    }
    return { file: null, resolution: RESOLUTION.UNRESOLVED, method: 'python-relative-import-missing' };
  }
  const all = table.get(specifier) ?? [];
  // A directory can be an import root only if it is not itself inside a package
  // (no __init__.py in the stripped prefix directory).
  const candidates = all.filter(item => !item.prefix || !(fileSet.has(`${item.prefix}/__init__.py`) || fileSet.has(`${item.prefix}/__init__.pyi`)));
  if (!candidates.length) return { file: null, resolution: RESOLUTION.EXTERNAL, method: 'python-module-not-in-snapshot' };
  const rank = item => (KNOWN_ROOTS.test(item.prefix) || projectDirs.has(item.prefix) || projectDirs.has(path.posix.dirname(item.prefix)) ? 0 : 1) * 1000 + item.depth;
  const sorted = [...candidates].sort((a, b) => rank(a) - rank(b));
  const best = sorted.filter(item => rank(item) === rank(sorted[0]));
  if (best.length === 1) return { file: best[0].file, resolution: RESOLUTION.RESOLVED, method: 'python-dotted-path' };
  const sameRoot = best.filter(item => item.file.split('/')[0] === fromFile.split('/')[0]);
  if (sameRoot.length === 1) return { file: sameRoot[0].file, resolution: RESOLUTION.RESOLVED, method: 'python-dotted-path-same-tree' };
  return { file: null, candidates: best.map(item => item.file), resolution: RESOLUTION.AMBIGUOUS, method: 'python-dotted-path-ambiguous' };
}

function resolveAll(localFacts, { packages = [] } = {}) {
  projectDirs = new Set(packages.filter(item => item.ecosystem === 'python').flatMap(item => [item.dir, item.dir ? `${item.dir}/src` : 'src']));
  const paths = [...localFacts.keys()];
  const fileSet = new Set(paths);
  const table = buildModuleTable(paths);
  const out = new Map();
  // Per file: top-level names and class members.
  const topLevel = new Map();
  const symbolsById = new Map();
  for (const [filePath, facts] of localFacts) {
    const names = new Map();
    for (const symbol of facts.symbols) {
      symbolsById.set(symbol.id, symbol);
      if (symbol.container === facts.symbols[0].id && symbol.kind !== 'module' && !names.get(symbol.name)?.typeChecking) names.set(symbol.name, symbol);
    }
    topLevel.set(filePath, names);
  }
  const membersOf = new Map();
  for (const symbol of symbolsById.values()) {
    if (!symbol.container) continue;
    if (!membersOf.has(symbol.container)) membersOf.set(symbol.container, new Map());
    // The last definition wins, as at run time; a setter shares its property's name and does not replace it.
    const members = membersOf.get(symbol.container);
    if (symbol.kind !== 'setter' || !members.has(symbol.name)) members.set(symbol.name, symbol);
  }

  // What `from <file> import <name>` binds, following re-exports (bounded).
  const exportMemo = new Map();
  const exportOf = (file, name, depth = 0) => {
    const key = `${file}\0${name}`;
    if (exportMemo.has(key)) return exportMemo.get(key);
    exportMemo.set(key, null); // cycle guard
    let result = null;
    const own = topLevel.get(file)?.get(name);
    if (own) result = { kind: 'symbol', symbol: own, reexported: depth > 0 };
    else if (depth < 6) {
      for (const item of localFacts.get(file)?.imports ?? []) {
        if (item.scope) continue; // bound inside a function
        const name_ = item.names.find(entry => entry.local === name);
        if (!name_) continue;
        const target = resolveModule(item.specifier, file, table, fileSet);
        if (!target.file) { result = { kind: 'external', module: item.specifier }; break; }
        if (item.kind === 'import') { result = { kind: 'module', file: target.file }; break; }
        result = exportOf(target.file, name_.imported, depth + 1);
        if (!result) {
          const submodule = resolveModule(item.specifier.endsWith('.') ? `${item.specifier}${name_.imported}` : `${item.specifier}.${name_.imported}`, file, table, fileSet);
          if (submodule.file) result = { kind: 'module', file: submodule.file };
        }
        break;
      }
    }
    if (!result && depth < 6) result = starExport(file, name, depth);
    exportMemo.set(key, result);
    return result;
  };
  /** Names bound by `from module import *`: public names only (or __all__, which decides `exported`). */
  function starExport(file, name, depth = 0) {
    if (name.startsWith('_')) return null;
    for (const item of localFacts.get(file)?.imports ?? []) {
      if (item.scope || !item.names.some(entry => entry.imported === '*')) continue;
      const target = resolveModule(item.specifier, file, table, fileSet);
      if (!target.file || target.file === file) continue;
      const found = exportOf(target.file, name, depth + 1);
      if (found?.kind === 'symbol') return found;
    }
    return null;
  }
  /** What one imported name is bound to: a symbol, a module, or something external. */
  const bindingOf = (item, name, filePath, target = resolveModule(item.specifier, filePath, table, fileSet)) => {
    if (item.kind === 'import') {
      if (name.path === item.specifier || !name.path) return target.file ? { kind: 'module', file: target.file } : { kind: 'external', module: item.specifier };
      const top = resolveModule(name.path, filePath, table, fileSet);
      return top.file ? { kind: 'module', file: top.file } : { kind: 'external', module: name.path };
    }
    if (!target.file) return { kind: 'external', module: item.specifier };
    const exported = exportOf(target.file, name.imported);
    if (exported) return exported;
    // `from pkg import submodule`
    const submodule = resolveModule(item.specifier.endsWith('.') ? `${item.specifier}${name.imported}` : `${item.specifier}.${name.imported}`, filePath, table, fileSet);
    return submodule.file ? { kind: 'module', file: submodule.file } : { kind: 'unknown', module: item.specifier, name: name.imported };
  };

  const resolvedHeritage = new Map();
  const classBases = classId => (resolvedHeritage.get(classId) ?? []).map(id => symbolsById.get(id)).filter(Boolean);
  const perFile = new Map();
  const openBases = []; // bases that need more than a module-level name: pkg.mod.Base, Base[T], a local class
  // Pass 1: imports, bindings and base classes for every file.
  for (const [filePath, local] of localFacts) {
    const { loads, scopes, ...shared } = local;
    const facts = { ...shared, imports: [], calls: [], uses: [], heritage: [] };
    // Bindings introduced by imports: local name → { kind: 'module', file } | { kind: 'symbol', symbol } | { kind: 'external' }.
    const bindings = new Map();
    for (const item of local.imports) {
      const target = resolveModule(item.specifier, filePath, table, fileSet);
      facts.imports.push({ ...item, resolvedFile: target.file, resolution: target.resolution, resolutionMethod: target.method, ...(target.candidates ? { candidates: target.candidates } : {}) });
      if (item.scope) continue; // visible only inside its function
      for (const name of item.names) if (name.local !== '*') bindings.set(name.local, bindingOf(item, name, filePath, target));
    }
    const ownTop = topLevel.get(filePath);
    const lookupName = name => {
      if (ownTop.has(name)) return { kind: 'symbol', symbol: ownTop.get(name), method: 'python-module-definition' };
      if (bindings.has(name)) return { ...bindings.get(name), method: 'python-import-binding' };
      const star = starExport(filePath, name);
      if (star) return { ...star, method: 'python-star-import' };
      if (BUILTINS.has(name)) return { kind: 'external', module: 'builtins', method: 'python-builtin' };
      return null;
    };
    for (const { expr, ...edge } of local.heritage) {
      const parts = edge.name.split('.');
      let target = lookupName(parts[0]);
      if (target?.kind === 'module' && parts.length === 2) { const exported = exportOf(target.file, parts[1]); const symbol = exported?.kind === 'symbol' ? exported.symbol : null; target = symbol ? { kind: 'symbol', symbol, method: 'python-module-attribute' } : null; }
      const to = target?.kind === 'symbol' && target.symbol.kind === 'class' ? target.symbol.id : null;
      if (!to && target?.kind !== 'external' && expr) openBases.push({ filePath, position: facts.heritage.length, from: edge.from, expr });
      facts.heritage.push({ ...edge, to, resolution: to ? RESOLUTION.RESOLVED : target?.kind === 'external' ? RESOLUTION.EXTERNAL : RESOLUTION.UNRESOLVED, method: to ? target.method : 'python-unbound-base', evidence: EVIDENCE.HEURISTIC });
      if (to) { if (!resolvedHeritage.has(edge.from)) resolvedHeritage.set(edge.from, []); resolvedHeritage.get(edge.from).push(to); }
    }
    perFile.set(filePath, { facts, lookupName });
  }
  // Pass 2: calls, with the whole project's base-class edges known.
  const findMember = (classSymbol, name, seen = new Set()) => {
    if (!classSymbol || seen.has(classSymbol.id)) return null;
    seen.add(classSymbol.id);
    const own = membersOf.get(classSymbol.id)?.get(name);
    if (own) return own;
    for (const base of classBases(classSymbol.id)) { const found = findMember(base, name, seen); if (found) return found; }
    return null;
  };
  const enclosingClass = symbol => {
    for (let current = symbol; current; current = symbolsById.get(current.container)) if (current.kind === 'class') return current;
    return null;
  };
  const callableTarget = symbol => symbol.kind === 'class' ? (membersOf.get(symbol.id)?.get('__init__') ?? symbol) : symbol;
  const memberNames = new Set([...symbolsById.values()].filter(symbol => symbol.kind === 'method' || symbol.kind === 'function').map(symbol => symbol.name));
  const getterNames = new Set([...symbolsById.values()].filter(symbol => symbol.kind === 'getter' || symbol.kind === 'setter').map(symbol => symbol.name));
  const types = new TypeEvaluator({
    scopesOf: file => localFacts.get(file)?.scopes, symbolsById, membersOf, findMember, classBases, exportOf,
    lookupModuleName: (file, name) => perFile.get(file).lookupName(name),
    resolveSubmodule: (file, name) => {
      if (!/(?:^|\/)__init__\.pyi?$/.test(file)) return null;
      const dir = path.posix.dirname(file);
      const found = [`${dir}/${name}.py`, `${dir}/${name}/__init__.py`, `${dir}/${name}.pyi`].find(candidate => fileSet.has(candidate));
      return found ? { kind: 'module', file: found } : null;
    },
    bindingOfImport: (item, file) => bindingOf(item, item.name, file),
    fixture: (name, file) => {
      if (!/(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$/.test(file)) return null;
      const own = topLevel.get(file)?.get(name);
      if (isFixture(own)) return own;
      for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
        const found = topLevel.get(dir === '.' ? 'conftest.py' : `${dir}/conftest.py`)?.get(name);
        if (isFixture(found)) return found;
        if (dir === '.' || dir === '/') return null;
      }
    }
  });
  for (const { filePath, position, from, expr } of openBases) {
    const value = types.evaluate(expr, filePath, symbolsById.get(symbolsById.get(from).container));
    const edge = perFile.get(filePath).facts.heritage[position];
    if (value?.kind === 'class' && value.id !== from) {
      Object.assign(edge, { to: value.id, resolution: RESOLUTION.RESOLVED, method: 'python-base-expression' });
      if (!resolvedHeritage.has(from)) resolvedHeritage.set(from, []);
      resolvedHeritage.get(from).push(value.id);
    } else if (value?.kind === 'external') Object.assign(edge, { resolution: RESOLUTION.EXTERNAL, method: 'python-base-expression' });
  }
  types.reset(); // answers computed before every base was known
  for (const [filePath, local] of localFacts) {
    const { facts, lookupName: lookupModuleName } = perFile.get(filePath);
    /** A name as seen from `owner`: enclosing function scopes first, then the module. */
    const lookupFrom = (name, owner) => {
      const bound = types.localBinding(name, owner);
      if (!bound) return lookupModuleName(name);
      if (bound.nested) return { kind: 'symbol', symbol: bound.nested, method: 'python-enclosing-scope-definition' };
      if (!bound.param && bound.bindings.length === 1 && bound.bindings[0].import) { const item = bound.bindings[0].import; return { ...bindingOf(item, item.name, filePath), method: 'python-import-binding' }; }
      return { kind: 'local' };
    };

    for (const call of local.calls) {
      let result = { resolution: RESOLUTION.UNRESOLVED, method: 'python-no-visible-binding' };
      const owner = symbolsById.get(call.from);
      const lookupName = name => lookupFrom(name, owner);
      const receiver = call.receiver;
      if (!receiver && call.member) {
        const target = lookupName(call.member);
        if (target?.kind === 'symbol') result = { to: callableTarget(target.symbol).id, resolution: RESOLUTION.RESOLVED, method: target.method };
        else if (target?.kind === 'external') result = { resolution: RESOLUTION.EXTERNAL, method: target.method };
      } else if (receiver && call.member) {
        const head = receiver.split('.')[0];
        if (receiver === 'self' || receiver === 'cls') {
          const found = findMember(enclosingClass(owner), call.member);
          if (found) result = { to: found.id, resolution: RESOLUTION.RESOLVED, method: 'python-self-method', dispatch: 'subclasses may override' };
          else result = { resolution: RESOLUTION.UNRESOLVED, method: 'python-self-member-not-found' };
        } else if (/^super\(.*\)$/.test(receiver)) {
          const cls = enclosingClass(owner);
          const found = classBases(cls?.id).map(base => findMember(base, call.member)).find(Boolean);
          result = found ? { to: found.id, resolution: RESOLUTION.RESOLVED, method: 'python-super-method' } : { resolution: RESOLUTION.UNRESOLVED, method: 'python-super-member-not-found' };
        } else if (receiver === head && !receiver.includes('(')) {
          const target = lookupName(head);
          if (target?.kind === 'module') {
            const exported = exportOf(target.file, call.member);
            const symbol = exported?.kind === 'symbol' ? exported.symbol : null;
            result = symbol ? { to: callableTarget(symbol).id, resolution: RESOLUTION.RESOLVED, method: 'python-module-attribute' } : { resolution: RESOLUTION.UNRESOLVED, method: 'python-module-attribute-missing' };
          } else if (target?.kind === 'symbol' && target.symbol.kind === 'class') {
            const found = findMember(target.symbol, call.member);
            result = found ? { to: found.id, resolution: RESOLUTION.RESOLVED, method: 'python-class-attribute' } : { resolution: RESOLUTION.UNRESOLVED, method: 'python-class-attribute-missing' };
          } else if (target?.kind === 'external') result = { resolution: RESOLUTION.EXTERNAL, method: 'python-external-module-attribute' };
        } else if (/^[A-Za-z_]\w*\(.*\)$/s.test(receiver)) {
          // ClassName(...).method(): the receiver is a fresh instance of a bound class.
          const target = lookupName(receiver.slice(0, receiver.indexOf('(')));
          if (target?.kind === 'symbol' && target.symbol.kind === 'class') {
            const found = findMember(target.symbol, call.member);
            result = found ? { to: found.id, resolution: RESOLUTION.RESOLVED, method: 'python-constructor-result-method', dispatch: 'exact class instance' } : { resolution: RESOLUTION.UNRESOLVED, method: 'python-class-attribute-missing' };
          }
        } else {
          // a.b.c(): resolve when the receiver is a dotted module path bound by `import a.b`.
          const target = lookupName(head);
          if (target?.kind === 'external') result = { resolution: RESOLUTION.EXTERNAL, method: 'python-external-module-attribute' };
          else if (target?.kind === 'module') {
            const module = resolveModule(receiver, filePath, table, fileSet);
            const exported = module.file ? exportOf(module.file, call.member) : null;
            const symbol = exported?.kind === 'symbol' ? exported.symbol : null;
            if (symbol) result = { to: callableTarget(symbol).id, resolution: RESOLUTION.RESOLVED, method: 'python-dotted-module-attribute' };
          }
        }
      }
      const { fx, ...site } = call;
      if (result.resolution === RESOLUTION.UNRESOLVED && fx) {
        // The binding alone does not say; the type of the receiver may.
        const value = types.evaluate(fx, filePath, owner);
        if (value?.kind === 'function') result = { to: value.id, resolution: RESOLUTION.RESOLVED, method: 'python-inferred-type' };
        else if (value?.kind === 'class') result = { to: callableTarget(symbolsById.get(value.id)).id, resolution: RESOLUTION.RESOLVED, method: 'python-inferred-type' };
        else if (value?.kind === 'instance') { const target = findMember(symbolsById.get(value.id), '__call__'); if (target) result = { to: target.id, resolution: RESOLUTION.RESOLVED, method: 'python-inferred-type' }; }
        else if (value?.kind === 'builtin' || (value?.kind === 'external' && !(CONTAINER_MODULES.test(value.module) && memberNames.has(call.member)))) result = { resolution: RESOLUTION.EXTERNAL, method: 'python-inferred-external' };
        else if (types.localBinding(rootName(fx), owner)) result = { resolution: RESOLUTION.UNRESOLVED, method: 'python-local-binding' };
      }
      facts.calls.push({ ...site, ...result, evidence: EVIDENCE.HEURISTIC });
    }
    // Property reads and writes, decorators, and functions or classes passed as values.
    for (const [from, expression, line, context] of local.loads ?? []) {
      const owner = symbolsById.get(from);
      const add = (to, kind) => { if (to && to !== from) facts.uses.push({ from, to, line, kind, method: 'python-inferred-type', evidence: EVIDENCE.HEURISTIC }); };
      if (expression[0] === 'a') {
        const attr = expression[2];
        if (!getterNames.has(attr) && context !== 'value' && context !== 'decorator') continue;
        const member = types.memberSymbol(types.evaluate(expression[1], filePath, owner), attr);
        if (!member) continue;
        if (member.kind === 'getter' || member.kind === 'setter') {
          const siblings = facts.path === member.file ? facts.symbols : localFacts.get(member.file).symbols;
          const wanted = context === 'write' ? 'setter' : 'getter';
          add(siblings.find(symbol => symbol.container === member.container && symbol.name === attr && symbol.kind === wanted)?.id, context === 'write' ? 'set' : 'get');
        } else if (context === 'decorator') add(member.id, 'decorator');
        else if (context === 'value' && ['function', 'method', 'class'].includes(member.kind)) add(member.id, 'ref');
        continue;
      }
      const target = lookupFrom(expression[1], owner);
      if (target?.kind === 'symbol' && ['function', 'class'].includes(target.symbol.kind)) add(target.symbol.id, context === 'decorator' ? 'decorator' : 'ref');
    }
    out.set(filePath, facts);
  }
  return out;
}

const pythonAdapter = {
  id: 'python-tree-sitter',
  version: '1.2.0',
  languages: [LANGUAGE],
  extensions: ['.py', '.pyi'],
  capabilities: {
    symbols: LEVEL.SYNTACTIC, imports: LEVEL.SYNTACTIC, 'call-sites': LEVEL.SYNTACTIC, 'call-resolution': LEVEL.HEURISTIC,
    references: LEVEL.HEURISTIC, 'type-hierarchy': LEVEL.HEURISTIC, 'dynamic-dispatch': LEVEL.HEURISTIC,
    'type-resolution': LEVEL.HEURISTIC, 'data-flow': LEVEL.NONE, 'control-flow': LEVEL.NONE
  },
  limitations: [
    'Types come only from annotations, constructor calls, evident return types, self attributes and context managers; a receiver of any other origin (for example a pytest fixture) stays unresolved.',
    'Bindings are assumed not to be rebound at run time (no monkey patching, decorators replacing functions, or conditional imports).',
    '__getattr__, getattr/setattr and dynamic imports are not followed.',
    'Package roots are inferred from file layout; ambiguous module names are reported as ambiguous, not guessed.',
    'Source-to-effect (taint) analysis is not available for Python.'
  ],
  async available() {
    try { parser = await loadGrammar('tree-sitter-python', 'tree-sitter-python.wasm'); return { ok: true }; }
    catch (error) { return { ok: false, reason: `Tree-sitter Python grammar unavailable (optional dependencies web-tree-sitter and tree-sitter-python): ${error.message}` }; }
  },
  extractFile(filePath, content) {
    if (!parser) throw new Error('python adapter used before available()');
    return extract(filePath, content, this);
  },
  resolveAll
};

export default pythonAdapter;
