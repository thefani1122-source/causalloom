/**
 * TypeScript / JavaScript language adapter.
 *
 * Symbols and call sites come from the TypeScript AST. Call targets, type
 * hierarchy and references are resolved with the TypeScript type checker over
 * a Program built from the snapshot. Limitations that are reported, not hidden:
 *   - `noLib` is used and node_modules are not loaded, so library types are
 *     unknown; calls into libraries are `external` or `unresolved`.
 *   - Calls through interfaces/abstract members resolve to the declaration;
 *     concrete implementations are `possible` dispatch targets.
 *   - Calls on values typed `any`/unknown stay `unresolved`.
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import { createProject, scriptKindFor } from '../parser.mjs';
import {
  CALLABLE_KINDS, EVIDENCE, LEVEL, RESOLUTION, emptyFacts, makeOrdinalCounter, moduleSymbolId,
  normalizeSignature, symbolId, textHash
} from './contract.mjs';
import { TsModuleResolver } from './ts-resolution.mjs';
import { extractPropertyDecls, propertyRefCollector } from './ts-properties.mjs';

const VERSION = '1.3.0';

const isFunctionInitializer = node => !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
/**
 * Does a variable's initializer hold functions (a handler map, a registry of
 * loaders, an array of callbacks)? Reading such a variable can run them, so
 * its readers are recorded as value uses (2026-12-31). Bounded; does not look
 * inside the functions it finds.
 */
function holdsFunctions(node) {
  if (!node) return false;
  let seen = 0;
  const walk = current => {
    if (++seen > 2000) return false;
    if (isFunctionInitializer(current) || ts.isMethodDeclaration(current)) return true;
    return !!ts.forEachChild(current, child => walk(child) || undefined);
  };
  return walk(node);
}
const hasModifier = (node, kind) => !!ts.canHaveModifiers?.(node) && (ts.getModifiers(node) ?? []).some(modifier => modifier.kind === kind);

function propertyNameText(name, sourceFile) {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return `[${name.expression.getText(sourceFile).slice(0, 60)}]`;
  return name.getText(sourceFile).slice(0, 60);
}

function decoratorNames(node, sourceFile) {
  if (!ts.canHaveDecorators?.(node)) return [];
  return (ts.getDecorators(node) ?? []).map(decorator => {
    const expression = decorator.expression;
    const target = ts.isCallExpression(expression) ? expression.expression : expression;
    const args = ts.isCallExpression(expression) ? expression.arguments.map(arg => arg.getText(sourceFile).slice(0, 80)) : [];
    return { name: target.getText(sourceFile).slice(0, 80), args };
  });
}

function spanOf(sourceFile, node) {
  const startOffset = node.getStart(sourceFile, false);
  const endOffset = node.getEnd();
  const start = sourceFile.getLineAndCharacterOfPosition(startOffset);
  const end = sourceFile.getLineAndCharacterOfPosition(endOffset);
  return { startLine: start.line + 1, startColumn: start.character + 1, endLine: end.line + 1, endColumn: end.character + 1, startOffset, endOffset };
}

function signatureText(sourceFile, node) {
  const start = node.getStart(sourceFile, false);
  if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) {
    if (node.initializer && isFunctionInitializer(node.initializer)) {
      const fn = node.initializer;
      return normalizeSignature(`${node.name.getText(sourceFile)} = ${sourceFile.text.slice(fn.getStart(sourceFile, false), fn.body.getStart(sourceFile, false))}`);
    }
    const end = node.initializer ? node.initializer.getStart(sourceFile, false) : node.getEnd();
    return normalizeSignature(sourceFile.text.slice(start, end).replace(/=\s*$/, ''));
  }
  if (ts.isPropertyAssignment(node) && isFunctionInitializer(node.initializer)) {
    const fn = node.initializer;
    return normalizeSignature(`${node.name.getText(sourceFile)}: ${sourceFile.text.slice(fn.getStart(sourceFile, false), fn.body.getStart(sourceFile, false))}`);
  }
  const body = node.body;
  if (body && (ts.isFunctionLike(node) || ts.isClassLike(node) === false)) {
    return normalizeSignature(sourceFile.text.slice(start, body.getStart(sourceFile, false)));
  }
  if (ts.isClassLike(node)) {
    const open = sourceFile.text.indexOf('{', node.name ? node.name.getEnd() : start);
    return normalizeSignature(sourceFile.text.slice(start, open > 0 ? open : node.getEnd()));
  }
  return normalizeSignature(node.getText(sourceFile), 2000);
}

function parameterShape(node) {
  const params = node.parameters ?? [];
  let min = 0;
  let rest = false;
  for (const param of params) {
    if (param.dotDotDotToken) rest = true;
    else if (!param.questionToken && !param.initializer) min++;
  }
  // `this` parameters are type-only.
  const effective = params.filter(param => !(ts.isIdentifier(param.name) && param.name.text === 'this'));
  return { min: Math.min(min, effective.length), max: rest ? null : effective.length, names: effective.map(param => ts.isIdentifier(param.name) ? param.name.text : '{…}') };
}

function visibilityOf(node) {
  if (node.name && ts.isPrivateIdentifier(node.name)) return 'private';
  if (hasModifier(node, ts.SyntaxKind.PrivateKeyword)) return 'private';
  if (hasModifier(node, ts.SyntaxKind.ProtectedKeyword)) return 'protected';
  return 'public';
}

/** Names exported from a module by local `export { a, b as c }` and `export default a`. */
function localExportNames(sourceFile) {
  const names = new Set();
  for (const statement of sourceFile.statements) {
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) names.add((element.propertyName ?? element.name).text);
    }
    if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression)) names.add(statement.expression.text);
  }
  // CommonJS: module.exports = { a, b } / exports.a = ...
  return names;
}

function isModuleLevel(node) {
  let current = node.parent;
  while (current && (ts.isVariableDeclarationList(current) || ts.isVariableStatement(current))) current = current.parent;
  return !!current && ts.isSourceFile(current);
}

function hasBody(node) { return !!node.body; }

/**
 * Walk one SourceFile and produce symbols. When `nodeMap` is given, every
 * declaration node (and its overload signatures) is mapped to the symbol id.
 */
export function extractSymbols(sourceFile, filePath, language, nodeMap) {
  const symbols = [];
  const nextOrdinal = makeOrdinalCounter();
  const exportNames = localExportNames(sourceFile);
  const moduleId = moduleSymbolId(language, filePath);
  const moduleSpan = spanOf(sourceFile, sourceFile);
  const moduleSymbol = {
    id: moduleId, name: path.posix.basename(filePath), qualifiedName: '<module>', kind: 'module', language, file: filePath,
    ...moduleSpan, startLine: 1, container: null, exported: null, signature: '', bodyHash: textHash(sourceFile.text), exportNames: []
  };
  symbols.push(moduleSymbol);
  nodeMap?.set(sourceFile, moduleId);
  const symbolByNode = new Map([[sourceFile, moduleSymbol]]);

  const add = (node, name, kind, container, extra = {}) => {
    const qualifiedName = container && container.kind !== 'module' ? `${container.qualifiedName}.${name}` : name;
    const ordinal = nextOrdinal(qualifiedName, kind);
    const id = symbolId(language, filePath, qualifiedName, kind, ordinal);
    const declNode = extra.declNode ?? node;
    const symbol = {
      id, name, qualifiedName, kind, language, file: filePath, ...spanOf(sourceFile, declNode),
      container: container?.id ?? null, signature: signatureText(sourceFile, node), bodyHash: textHash(declNode.getText(sourceFile)),
      ...extra.fields
    };
    symbols.push(symbol);
    symbolByNode.set(node, symbol);
    nodeMap?.set(node, id);
    if (declNode !== node) nodeMap?.set(declNode, id);
    return symbol;
  };

  const exportedTopLevel = (node, name) => hasModifier(node, ts.SyntaxKind.ExportKeyword) || (name !== null && exportNames.has(name));

  const visit = (node, container) => {
    let next = container;
    if (ts.isFunctionDeclaration(node)) {
      const name = node.name?.text ?? (hasModifier(node, ts.SyntaxKind.DefaultKeyword) ? 'default' : null);
      if (name) {
        if (!hasBody(node) && node.parent && (ts.isSourceFile(node.parent) || ts.isModuleBlock(node.parent))) {
          // Overload signature: map it to the implementation that follows.
          const implementation = node.parent.statements.find(statement => statement !== node && ts.isFunctionDeclaration(statement) && statement.name?.text === name && statement.body);
          if (implementation) { pendingOverloads.push([node, implementation]); return; }
        }
        next = add(node, name, 'function', container, { fields: {
          exported: container.kind === 'module' ? exportedTopLevel(node, name) : false,
          async: hasModifier(node, ts.SyntaxKind.AsyncKeyword), params: parameterShape(node), decorators: []
        } });
      }
    } else if (ts.isClassDeclaration(node) || (ts.isClassExpression(node) && node.name)) {
      const name = node.name?.text ?? 'default';
      next = add(node, name, 'class', container, { fields: {
        exported: container.kind === 'module' ? exportedTopLevel(node, name) : false,
        abstract: hasModifier(node, ts.SyntaxKind.AbstractKeyword), decorators: decoratorNames(node, sourceFile)
      } });
    } else if (ts.isInterfaceDeclaration(node)) {
      next = add(node, node.name.text, 'interface', container, { fields: { exported: container.kind === 'module' ? exportedTopLevel(node, node.name.text) : false } });
    } else if (ts.isTypeAliasDeclaration(node)) {
      add(node, node.name.text, 'type', container, { fields: { exported: container.kind === 'module' ? exportedTopLevel(node, node.name.text) : false } });
      return;
    } else if (ts.isEnumDeclaration(node)) {
      add(node, node.name.text, 'enum', container, { fields: { exported: container.kind === 'module' ? exportedTopLevel(node, node.name.text) : false } });
      return;
    } else if (ts.isModuleDeclaration(node) && ts.isIdentifier(node.name)) {
      next = add(node, node.name.text, 'namespace', container, { fields: { exported: container.kind === 'module' ? exportedTopLevel(node, node.name.text) : false } });
    } else if ((ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) && node.parent && (ts.isClassLike(node.parent) || ts.isInterfaceDeclaration(node.parent) || ts.isObjectLiteralExpression(node.parent))) {
      const name = propertyNameText(node.name, sourceFile);
      const inInterface = ts.isInterfaceDeclaration(node.parent);
      if (!inInterface && !hasBody(node) && !hasModifier(node, ts.SyntaxKind.AbstractKeyword)) {
        const implementation = node.parent.members?.find(member => member !== node && ts.isMethodDeclaration(member) && propertyNameText(member.name, sourceFile) === name && member.body);
        if (implementation) { pendingOverloads.push([node, implementation]); return; }
      }
      next = add(node, name, inInterface ? 'method-signature' : 'method', container, { fields: {
        exported: container.exported === true && visibilityOf(node) !== 'private',
        visibility: visibilityOf(node), static: hasModifier(node, ts.SyntaxKind.StaticKeyword),
        abstract: hasModifier(node, ts.SyntaxKind.AbstractKeyword), async: hasModifier(node, ts.SyntaxKind.AsyncKeyword),
        params: parameterShape(node), decorators: decoratorNames(node, sourceFile)
      } });
    } else if (ts.isConstructorDeclaration(node)) {
      if (!hasBody(node)) {
        const implementation = node.parent.members.find(member => member !== node && ts.isConstructorDeclaration(member) && member.body);
        if (implementation) { pendingOverloads.push([node, implementation]); return; }
      }
      next = add(node, 'constructor', 'constructor', container, { fields: {
        exported: container.exported === true, visibility: visibilityOf(node), params: parameterShape(node), decorators: []
      } });
    } else if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
      next = add(node, propertyNameText(node.name, sourceFile), ts.isGetAccessorDeclaration(node) ? 'getter' : 'setter', container, { fields: {
        exported: container.exported === true && visibilityOf(node) !== 'private', visibility: visibilityOf(node), static: hasModifier(node, ts.SyntaxKind.StaticKeyword), params: parameterShape(node), decorators: decoratorNames(node, sourceFile)
      } });
    } else if (ts.isPropertyDeclaration(node) && ts.isClassLike(node.parent)) {
      const name = propertyNameText(node.name, sourceFile);
      const fnInit = isFunctionInitializer(node.initializer);
      next = add(node, name, fnInit ? 'method' : 'field', container, { fields: {
        exported: container.exported === true && visibilityOf(node) !== 'private', visibility: visibilityOf(node),
        static: hasModifier(node, ts.SyntaxKind.StaticKeyword), readonly: hasModifier(node, ts.SyntaxKind.ReadonlyKeyword),
        ...(fnInit ? { async: hasModifier(node.initializer, ts.SyntaxKind.AsyncKeyword), params: parameterShape(node.initializer) } : {}),
        decorators: decoratorNames(node, sourceFile)
      } });
      if (fnInit) nodeMap?.set(node.initializer, next.id);
    } else if (ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.parent) && isFunctionInitializer(node.initializer) && container.kind !== 'module') {
      const name = propertyNameText(node.name, sourceFile);
      next = add(node, name, 'function', container, { fields: { exported: container.exported === true, async: hasModifier(node.initializer, ts.SyntaxKind.AsyncKeyword), params: parameterShape(node.initializer), decorators: [] } });
      nodeMap?.set(node.initializer, next.id);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text;
      const statement = node.parent?.parent;
      const exported = statement && ts.isVariableStatement(statement) && isModuleLevel(node) ? exportedTopLevel(statement, name) : false;
      if (isFunctionInitializer(node.initializer)) {
        next = add(node, name, 'function', container, { fields: { exported, async: hasModifier(node.initializer, ts.SyntaxKind.AsyncKeyword), params: parameterShape(node.initializer), decorators: [] } });
        nodeMap?.set(node.initializer, next.id);
      } else if (node.initializer && ts.isClassExpression(node.initializer)) {
        next = add(node, name, 'class', container, { fields: { exported, decorators: decoratorNames(node.initializer, sourceFile) } });
        nodeMap?.set(node.initializer, next.id);
        symbolByNode.set(node.initializer, next);
        for (const member of node.initializer.members) visit(member, next);
        return;
      } else if (isModuleLevel(node)) {
        const isConst = !!(node.parent.flags & ts.NodeFlags.Const);
        next = add(node, name, 'variable', container, { fields: { exported, const: isConst, decorators: [], ...(holdsFunctions(node.initializer) ? { holdsFunctions: true } : {}) } });
        // `export const api = { a() {}, b: () => {} }`: members become symbols.
        if (node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
          for (const property of node.initializer.properties) visit(property, next);
          return;
        }
      }
    }
    ts.forEachChild(node, child => visit(child, next));
  };

  const pendingOverloads = [];
  ts.forEachChild(sourceFile, child => visit(child, moduleSymbol));
  for (const [overload, implementation] of pendingOverloads) {
    const target = symbolByNode.get(implementation);
    if (target) {
      nodeMap?.set(overload, target.id);
      target.overloads = (target.overloads ?? 0) + 1;
    }
  }
  moduleSymbol.exportNames = symbols.filter(symbol => symbol.exported && symbol.container === moduleId).map(symbol => symbol.name);
  return { symbols, symbolByNode };
}

/** Raw imports with their syntax; resolution is added by the caller. */
function extractImports(sourceFile) {
  const imports = [];
  const line = node => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)) {
      const names = [];
      const clause = statement.importClause;
      if (clause?.name) names.push({ imported: 'default', local: clause.name.text });
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) names.push({ imported: '*', local: clause.namedBindings.name.text });
        else for (const element of clause.namedBindings.elements) names.push({ imported: (element.propertyName ?? element.name).text, local: element.name.text });
      }
      imports.push({ specifier: statement.moduleSpecifier.text, kind: clause?.isTypeOnly ? 'type-import' : 'import', names, line: line(statement) });
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier)) {
      const names = statement.exportClause && ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements.map(element => ({ imported: (element.propertyName ?? element.name).text, local: element.name.text }))
        : [{ imported: '*', local: statement.exportClause && ts.isNamespaceExport(statement.exportClause) ? statement.exportClause.name.text : '*' }];
      imports.push({ specifier: statement.moduleSpecifier.text, kind: 're-export', names, line: line(statement) });
    } else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference) && ts.isStringLiteralLike(statement.moduleReference.expression)) {
      imports.push({ specifier: statement.moduleReference.expression.text, kind: 'import', names: [{ imported: '=', local: statement.name.text }], line: line(statement) });
    }
  }
  const visit = node => {
    if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) imports.push({ specifier: node.arguments[0].text, kind: 'dynamic-import', names: [], line: line(node) });
      else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') imports.push({ specifier: node.arguments[0].text, kind: 'require', names: [], line: line(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return imports;
}

/** How a call's result is consumed; a `statement` call to an async function is a floating promise. */
function consumptionOf(call) {
  let node = call;
  let parent = node.parent;
  while (parent && (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent) || ts.isTypeAssertionExpression(parent) || ts.isSatisfiesExpression?.(parent))) { node = parent; parent = parent.parent; }
  if (!parent) return 'other';
  if (ts.isAwaitExpression(parent)) return 'await';
  if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === node)) return 'return';
  if (ts.isPropertyAccessExpression(parent) && ['then', 'catch', 'finally'].includes(parent.name.text)) return 'chained';
  if (ts.isVoidExpression(parent)) return 'void';
  if (ts.isExpressionStatement(parent)) return 'statement';
  if (ts.isVariableDeclaration(parent) || (ts.isBinaryExpression(parent) && parent.right === node)) return 'assigned';
  if (ts.isCallExpression(parent) || ts.isNewExpression(parent) || ts.isArrayLiteralExpression(parent)) return 'argument';
  if (ts.isIfStatement(parent) || ts.isConditionalExpression(parent) || ts.isPrefixUnaryExpression(parent) || ts.isBinaryExpression(parent)) return 'condition';
  return 'other';
}

/** Whether the call sits in the protected block of a try statement inside the same function. */
function tryContext(call) {
  let child = call;
  let current = call.parent;
  while (current && !ts.isFunctionLike(current) && !ts.isSourceFile(current)) {
    if (ts.isTryStatement(current)) {
      if (current.tryBlock === child) return current.catchClause ? 'try-catch' : 'try-finally';
      if (current.catchClause === child) return 'in-catch';
    }
    child = current;
    current = current.parent;
  }
  return 'none';
}

function rootIdentifier(expression) {
  let current = expression;
  while (current && (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current) || ts.isCallExpression(current) || ts.isNonNullExpression(current) || ts.isParenthesizedExpression(current))) {
    current = current.expression;
  }
  return current && ts.isIdentifier(current) ? current : null;
}

function getTargetSymbol(checker, node) {
  if (!node) return undefined;
  let symbol;
  try { symbol = checker.getSymbolAtLocation(node); } catch { return undefined; }
  if (symbol && (symbol.flags & ts.SymbolFlags.Alias)) {
    try { symbol = checker.getAliasedSymbol(symbol); } catch { /* unresolved alias */ }
  }
  return symbol;
}

/** Map a checker symbol's declarations to project symbol ids. */
function declarationTargets(symbol, nodeMap, isProjectFile = () => true) {
  const ids = new Set();
  let declaredSomewhere = false;
  let indirect = false;
  for (const declaration of symbol?.declarations ?? []) {
    if (!isProjectFile(declaration.getSourceFile().fileName)) { declaredSomewhere = true; continue; }
    // A call through a parameter, local, or non-function property is an
    // indirect call: the value's origin decides the target, not its name.
    if (ts.isParameter(declaration) || ts.isBindingElement(declaration) ||
      (ts.isVariableDeclaration(declaration) && !isFunctionInitializer(declaration.initializer) && !(declaration.initializer && ts.isClassExpression(declaration.initializer))) ||
      ((ts.isPropertyDeclaration(declaration) || ts.isPropertySignature(declaration)) && !isFunctionInitializer(declaration.initializer) && !nodeMap.get(declaration))) {
      indirect = true;
      continue;
    }
    let node = declaration;
    // `const f = () => {}` declares the variable; the symbol is keyed on it.
    const mapped = nodeMap.get(node) ?? (ts.isVariableDeclaration(node) && node.initializer ? nodeMap.get(node.initializer) : undefined);
    if (mapped) ids.add(mapped);
    else if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) { const id = nodeMap.get(node); if (id) ids.add(id); }
  }
  return { ids: [...ids], declaredSomewhere, indirect };
}

function calleeDisplay(expression, sourceFile) {
  const text = expression.getText(sourceFile).replace(/\s+/g, ' ');
  return text.length > 120 ? `${text.slice(0, 117)}…` : text;
}

/**
 * Extract call sites and type-hierarchy edges for one file and resolve them
 * with the checker. `ownerOf(node)` returns the innermost symbol id enclosing a node.
 */
function extractRelations(sourceFile, filePath, { checker, nodeMap, symbolByNode, moduleId, externalLocals, isProjectFile, propertyCollector = null, callableNames = new Set(), holderNames = new Set() }) {
  const calls = [];
  const uses = [];
  const heritage = [];
  const ownerStack = [moduleId];

  /**
   * What a local name stands for when it was taken out of something else:
   *   const { cancel } = await import('./runner')      the export `cancel`
   *   const Page = lazy(() => import('./Page'))        the default export
   */
  const origin = symbol => {
    const declaration = symbol?.declarations?.length === 1 ? symbol.declarations[0] : null;
    if (!declaration) return symbol;
    let found;
    try {
      if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent) && !declaration.dotDotDotToken) {
        const name = declaration.propertyName ?? declaration.name;
        if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) found = checker.getTypeAtLocation(declaration.parent).getProperty(name.text);
      } else if (ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isCallExpression(declaration.initializer) && ts.isArrowFunction(declaration.initializer.arguments[0] ?? declaration)) {
        let body = declaration.initializer.arguments[0].body;
        let name = 'default';
        if (ts.isCallExpression(body) && ts.isPropertyAccessExpression(body.expression) && body.expression.name.text === 'then') {
          name = /\bdefault\s*:\s*\w+\.(\w+)/.exec(body.arguments[0]?.getText() ?? '')?.[1] ?? /=>\s*\w+\.(\w+)\s*$/.exec(body.arguments[0]?.getText() ?? '')?.[1];
          body = body.expression.expression;
        }
        if (name && ts.isCallExpression(body) && body.expression.kind === ts.SyntaxKind.ImportKeyword && body.arguments[0]) {
          const module = checker.getSymbolAtLocation(body.arguments[0]);
          found = module && checker.getExportsOfModule(module).find(item => item.name === name);
        }
      }
      if (found && (found.flags & ts.SymbolFlags.Alias)) found = checker.getAliasedSymbol(found);
    } catch { /* keep the local name */ }
    return found ?? symbol;
  };

  const resolveCall = (call, calleeNode) => {
    const symbol = origin(getTargetSymbol(checker, calleeNode));
    if (!symbol) {
      const root = rootIdentifier(ts.isCallExpression(call) || ts.isNewExpression(call) ? call.expression : call);
      if (root && externalLocals.has(root.text)) return { resolution: RESOLUTION.EXTERNAL, method: 'import-from-external-module', evidence: EVIDENCE.STATIC, to: null };
      // A bare identifier with no declaration anywhere: an ambient global
      // (test-framework globals such as describe/it/expect, runtime globals).
      if (root && root === (ts.isCallExpression(call) || ts.isNewExpression(call) ? call.expression : null) && !getTargetSymbol(checker, root)) {
        return { resolution: RESOLUTION.UNRESOLVED, method: 'undeclared-global', evidence: EVIDENCE.STATIC, to: null };
      }
      return { resolution: RESOLUTION.UNRESOLVED, method: 'typescript-checker', evidence: EVIDENCE.STATIC, to: null };
    }
    let { ids, declaredSomewhere, indirect } = declarationTargets(symbol, nodeMap, isProjectFile);
    if ((ts.isNewExpression(call) || call.expression.kind === ts.SyntaxKind.SuperKeyword) && ids.length === 1) {
      // `new C()` and `super()` target the constructor when one is declared.
      const classDecl = symbol.declarations?.find(decl => ts.isClassLike(decl));
      const ctor = classDecl?.members.find(member => ts.isConstructorDeclaration(member) && member.body);
      if (ctor && nodeMap.get(ctor)) ids = [nodeMap.get(ctor)];
    }
    if (ids.length === 1) {
      const decl = symbol.declarations?.[0];
      const viaInterface = decl && (ts.isMethodSignature(decl) || ts.isPropertySignature(decl) || hasModifier(decl, ts.SyntaxKind.AbstractKeyword));
      return { resolution: RESOLUTION.RESOLVED, method: 'typescript-checker', evidence: EVIDENCE.STATIC, to: ids[0], ...(viaInterface ? { dispatch: 'interface-or-abstract' } : {}) };
    }
    if (ids.length > 1) return { resolution: RESOLUTION.AMBIGUOUS, method: 'typescript-checker', evidence: EVIDENCE.STATIC, to: null, candidates: ids };
    if (indirect) return { resolution: RESOLUTION.UNRESOLVED, method: 'indirect-call-through-value', evidence: EVIDENCE.STATIC, to: null };
    // Declared, but not in the project (standard library or ambient declarations).
    return { resolution: declaredSomewhere ? RESOLUTION.EXTERNAL : RESOLUTION.UNRESOLVED, method: declaredSomewhere ? 'typescript-checker-library-declaration' : 'typescript-checker', evidence: EVIDENCE.STATIC, to: null };
  };

  /**
   * Uses of a function, accessor or class that are not call expressions:
   *   get / set   reading or assigning an accessor runs it
   *   jsx         <Component /> renders (calls) the component
   *   decorator   @decorate without parentheses
   *   ref         the function or class is passed around as a value (callback, registry, DI token)
   */
  const collectUse = node => {
    const parent = node.parent;
    if (!parent || ts.isPartOfTypeNode(node)) return;
    const access = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : null;
    const outer = access ?? node;
    const holder = outer.parent;
    if (!access) {
      if (parent.name === node && !ts.isShorthandPropertyAssignment(parent)) return; // a declaration or property name
      if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isExportSpecifier(parent) || ts.isExportAssignment(parent) || ts.isNamespaceImport(parent)) return;
      if (ts.isBindingElement(parent) && parent.propertyName === node) return;
      if (ts.isExpressionWithTypeArguments(parent) || ts.isTypeQueryNode(parent) || ts.isQualifiedName(parent) || ts.isLabeledStatement(parent)) return;
      // Class.member: the member is the use. But `REGISTRY.get(name)` on a variable
      // that holds functions reads those functions: the variable is the use.
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node && !holderNames.has(node.text)) return;
    }
    if ((ts.isCallExpression(holder) || ts.isNewExpression(holder)) && holder.expression === outer) return; // recorded as a call
    if (ts.isExpressionWithTypeArguments(holder) || ts.isJsxClosingElement(holder)) return;
    const symbol = ts.isShorthandPropertyAssignment(parent) ? checker.getShorthandAssignmentValueSymbol(parent) : getTargetSymbol(checker, node);
    const target = origin(symbol && (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol);
    if (!target) return;
    const add = (declaration, kind) => {
      const to = nodeMap.get(declaration) ?? (declaration.initializer ? nodeMap.get(declaration.initializer) : undefined);
      if (to && to !== ownerStack.at(-1)) uses.push({ from: ownerStack.at(-1), to, line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1, kind });
    };
    const declarations = (target.declarations ?? []).filter(declaration => isProjectFile(declaration.getSourceFile().fileName));
    if (declarations.some(ts.isAccessor)) {
      const assigned = ts.isBinaryExpression(holder) && holder.left === outer && holder.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && holder.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
      const stepped = (ts.isPrefixUnaryExpression(holder) || ts.isPostfixUnaryExpression(holder)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(holder.operator);
      const writes = assigned || stepped;
      const reads = !assigned || holder.operatorToken.kind !== ts.SyntaxKind.EqualsToken;
      for (const declaration of declarations) {
        if (reads && ts.isGetAccessorDeclaration(declaration)) add(declaration, 'get');
        if (writes && ts.isSetAccessorDeclaration(declaration)) add(declaration, 'set');
      }
      return;
    }
    // A variable that holds functions (a handler map, a registry of loaders):
    // reading it is a value use of the variable. declarationTargets calls such
    // a variable indirect, which is right for a CALL through it and wrong here.
    const holding = declarations.find(item => ts.isVariableDeclaration(item) && nodeMap.get(item) && holdsFunctions(item.initializer));
    if (holding) { add(holding, 'ref'); return; }
    const { ids } = declarationTargets(target, nodeMap, isProjectFile);
    if (ids.length !== 1) return;
    const kind = ts.isJsxOpeningLikeElement(holder) && holder.tagName === outer ? 'jsx' : ts.isDecorator(holder) ? 'decorator' : 'ref';
    const declaration = declarations.find(item => nodeMap.get(item) === ids[0] || (item.initializer && nodeMap.get(item.initializer) === ids[0]));
    if (declaration && (ts.isFunctionLike(declaration) || ts.isClassLike(declaration) || isFunctionInitializer(declaration.initializer) || (declaration.initializer && ts.isClassExpression(declaration.initializer)))) add(declaration, kind);
  };

  const visit = node => {
    if (ts.isIdentifier(node)) {
      if (callableNames.has(node.text)) collectUse(node);
      propertyCollector?.visit(node, ownerStack.at(-1));
      return;
    }
    const ownedId = symbolByNode.get(node)?.id ?? (node !== sourceFile ? nodeMap.get(node) : undefined);
    const pushed = ownedId && ownedId !== ownerStack.at(-1) && !ts.isSourceFile(node);
    if (pushed) ownerStack.push(ownedId);
    propertyCollector?.visit(node, ownerStack.at(-1));

    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const expression = node.expression;
      const isImportCall = expression.kind === ts.SyntaxKind.ImportKeyword;
      if (!isImportCall) {
        const calleeNode = ts.isPropertyAccessExpression(expression) ? expression.name : expression;
        const span = spanOf(sourceFile, node);
        const member = ts.isPropertyAccessExpression(expression) ? expression.name.text : ts.isIdentifier(expression) ? expression.text : null;
        const resolved = resolveCall(node, calleeNode);
        calls.push({
          from: ownerStack.at(-1),
          name: calleeDisplay(expression, sourceFile),
          member,
          receiver: ts.isPropertyAccessExpression(expression) ? calleeDisplay(expression.expression, sourceFile).slice(0, 80) : null,
          construct: ts.isNewExpression(node),
          line: span.startLine, column: span.startColumn, endLine: span.endLine,
          argCount: node.arguments?.length ?? 0,
          spread: (node.arguments ?? []).some(arg => ts.isSpreadElement(arg)),
          consumption: consumptionOf(node),
          tryContext: tryContext(node),
          ...resolved
        });
      }
    }
    if ((ts.isClassLike(node) || ts.isInterfaceDeclaration(node)) && node.heritageClauses) {
      const from = nodeMap.get(node) ?? nodeMap.get(node.parent);
      if (from) {
        for (const clause of node.heritageClauses) {
          const kind = clause.token === ts.SyntaxKind.ImplementsKeyword ? 'implements' : 'extends';
          for (const type of clause.types) {
            const expression = type.expression;
            const symbol = getTargetSymbol(checker, ts.isPropertyAccessExpression(expression) ? expression.name : expression);
            const { ids, declaredSomewhere } = declarationTargets(symbol, nodeMap, isProjectFile);
            const line = sourceFile.getLineAndCharacterOfPosition(type.getStart(sourceFile)).line + 1;
            heritage.push({
              from, kind, name: expression.getText(sourceFile).slice(0, 120), line,
              to: ids.length === 1 ? ids[0] : null,
              ...(ids.length > 1 ? { candidates: ids } : {}),
              resolution: ids.length === 1 ? RESOLUTION.RESOLVED : ids.length > 1 ? RESOLUTION.AMBIGUOUS : declaredSomewhere ? RESOLUTION.EXTERNAL : (externalLocals.has(rootIdentifier(expression)?.text) ? RESOLUTION.EXTERNAL : RESOLUTION.UNRESOLVED),
              method: 'typescript-checker', evidence: EVIDENCE.STATIC
            });
          }
        }
      }
    }
    // An object literal given an interface's type implements it, as a class
    // that says `implements` does: `const store: Store = { save() {} }` and
    // `{ save() {} } satisfies Store`. Without this a seam's real implementation
    // read as "0 callers, no test reaches" while production called it through
    // the interface (Lampcode's postgresBuildStore: BuildStore, 2026-12-31).
    if (ts.isVariableDeclaration(node) && node.initializer) {
      let init = node.initializer;
      let typeNode = node.type;
      for (;;) {
        if (ts.isParenthesizedExpression(init)) { init = init.expression; continue; }
        if (ts.isSatisfiesExpression?.(init)) { typeNode = typeNode ?? init.type; init = init.expression; continue; }
        if (ts.isAsExpression(init) && !(ts.isTypeReferenceNode(init.type) && init.type.typeName.getText(sourceFile) === 'const')) { typeNode = typeNode ?? init.type; init = init.expression; continue; }
        break;
      }
      const from = nodeMap.get(node);
      if (from && typeNode && ts.isTypeReferenceNode(typeNode) && ts.isObjectLiteralExpression(init)) {
        const nameNode = ts.isQualifiedName(typeNode.typeName) ? typeNode.typeName.right : typeNode.typeName;
        const symbol = getTargetSymbol(checker, nameNode);
        const { ids, declaredSomewhere } = declarationTargets(symbol, nodeMap, isProjectFile);
        if (ids.length || declaredSomewhere) {
          heritage.push({
            from, kind: 'implements', name: typeNode.typeName.getText(sourceFile).slice(0, 120),
            line: sourceFile.getLineAndCharacterOfPosition(typeNode.getStart(sourceFile)).line + 1,
            to: ids.length === 1 ? ids[0] : null,
            ...(ids.length > 1 ? { candidates: ids } : {}),
            resolution: ids.length === 1 ? RESOLUTION.RESOLVED : ids.length > 1 ? RESOLUTION.AMBIGUOUS : RESOLUTION.EXTERNAL,
            method: 'typescript-checker-typed-object-literal', evidence: EVIDENCE.STATIC
          });
        }
      }
    }
    ts.forEachChild(node, visit);
    if (pushed) ownerStack.pop();
  };
  visit(sourceFile);
  return { calls, heritage, uses };
}

/** Local names bound by imports from modules outside the snapshot. */
function externalImportLocals(imports) {
  const locals = new Set();
  for (const item of imports) if (item.resolution === 'external') for (const name of item.names) locals.add(name.local);
  return locals;
}

function annotateImports(imports, filePath, resolver) {
  return imports.map(item => {
    const { resolved, kind } = resolver.resolve(item.specifier, filePath);
    return { ...item, resolvedFile: resolved, resolution: resolved ? 'resolved' : kind === 'external' ? 'external' : 'unresolved', resolutionMethod: kind };
  });
}

function isTsLike(filePath) {
  return /\.(?:[cm]?[jt]sx?)$/i.test(filePath);
}

export const typescriptAdapter = {
  id: 'typescript-compiler',
  version: VERSION,
  languages: ['typescript', 'javascript'],
  extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
  capabilities: {
    symbols: LEVEL.SEMANTIC,
    imports: LEVEL.SEMANTIC,
    'call-sites': LEVEL.SEMANTIC,
    'call-resolution': LEVEL.SEMANTIC,
    references: LEVEL.SEMANTIC,
    'type-hierarchy': LEVEL.SEMANTIC,
    'dynamic-dispatch': LEVEL.HEURISTIC,
    'type-resolution': LEVEL.SYNTACTIC,
    'data-flow': LEVEL.SEMANTIC,
    'control-flow': LEVEL.HEURISTIC
  },
  limitations: [
    'Standard library declarations (ES2023, DOM) are loaded; third-party packages in node_modules are not, so calls into them are external (import from a package) or unresolved.',
    'Test-framework globals (describe/it/expect) without imports are unresolved unless their type packages are in the snapshot.',
    'Calls through interfaces or abstract members resolve to the declaration; implementations are reported as possible dispatch targets.',
    'Values typed any/unknown and computed member access are left unresolved.',
    'Global script declarations shared without imports are not tracked for incremental invalidation.'
  ],
  async available() { return { ok: true }; },

  /**
   * Hash of what other files can depend on: the token stream without comments
   * and whitespace. Kept: triple-slash directives (they change the program)
   * and, in JavaScript, JSDoc blocks (they can carry types). Used for the
   * dependency part of fingerprints, so comment/formatting edits in a widely
   * imported file do not invalidate every importer.
   */
  dependencyHash(filePath, content) {
    const isJs = /\.(?:[cm]?jsx?)$/i.test(filePath);
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, /x$/i.test(filePath) ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard, content);
    const hash = createHash('sha256');
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
      if (kind === ts.SyntaxKind.WhitespaceTrivia || kind === ts.SyntaxKind.NewLineTrivia) continue;
      const text = scanner.getTokenText();
      if (kind === ts.SyntaxKind.SingleLineCommentTrivia && !text.startsWith('///')) continue;
      if (kind === ts.SyntaxKind.MultiLineCommentTrivia && !(isJs && text.startsWith('/**'))) continue;
      hash.update(text).update('\u0000');
    }
    return hash.digest('hex');
  },

  /** Syntactic, single-file extraction (no checker). Used for base revisions in diffs. */
  extractFile(filePath, content) {
    const language = /\.(?:[cm]?tsx?)$/i.test(filePath) ? 'typescript' : 'javascript';
    const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKindFor(filePath));
    const { symbols } = extractSymbols(sourceFile, filePath, language);
    const facts = emptyFacts(filePath, language, null, this);
    facts.symbols = symbols;
    facts.imports = extractImports(sourceFile);
    facts.propertyDecls = extractPropertyDecls(sourceFile, filePath);
    return facts;
  },

  /**
   * Full extraction with semantic resolution.
   * @param {{ files: Record<string,string>, paths: string[], hashes: Map<string,string>, reuse?: object }} context
   */
  async indexFiles({ files, paths, hashes, reuse = {} }) {
    const codePaths = Object.keys(files).filter(isTsLike);
    const resolver = reuse.resolver ?? new TsModuleResolver(files, codePaths);
    const project = createProject(files, { resolver, sourceFileCache: reuse.sourceFileCache, oldProgram: reuse.oldProgram, skipFunctionIndex: true, withLib: reuse.withLib ?? true });
    const { program } = project;
    const checker = program.getTypeChecker();
    // Pass 1: symbol ids for every file, so calls into cached files resolve.
    const nodeMap = new WeakMap();
    const perFile = new Map();
    for (const filePath of codePaths) {
      const sourceFile = program.getSourceFile(project.pathToVirtual.get(filePath));
      if (!sourceFile) continue;
      const language = /\.(?:[cm]?tsx?)$/i.test(filePath) ? 'typescript' : 'javascript';
      const { symbols, symbolByNode } = extractSymbols(sourceFile, filePath, language, nodeMap);
      perFile.set(filePath, { sourceFile, symbols, symbolByNode, language });
    }
    // Names that can be used without a call expression (accessors, components, callbacks).
    const callableNames = new Set();
    if (paths.length) for (const { symbols } of perFile.values()) for (const symbol of symbols) if (symbol.kind !== 'constructor' && (CALLABLE_KINDS.has(symbol.kind) || symbol.kind === 'class' || (symbol.kind === 'variable' && symbol.holdsFunctions))) callableNames.add(symbol.name);
    const holderNames = new Set();
    if (paths.length) for (const { symbols } of perFile.values()) for (const symbol of symbols) if (symbol.kind === 'variable' && symbol.holdsFunctions) holderNames.add(symbol.name);
    // Pass 2: relations for the requested files only.
    const output = new Map();
    for (const filePath of paths) {
      const entry = perFile.get(filePath);
      if (!entry) continue;
      const facts = emptyFacts(filePath, entry.language, hashes.get(filePath) ?? null, this);
      facts.symbols = entry.symbols;
      facts.imports = annotateImports(extractImports(entry.sourceFile), filePath, resolver);
      const propertyCollector = propertyRefCollector(entry.sourceFile, { checker, pathOf: project.pathOf, isProjectFile: project.isProjectFile });
      const relations = extractRelations(entry.sourceFile, filePath, {
        checker, nodeMap, symbolByNode: entry.symbolByNode,
        moduleId: moduleSymbolId(entry.language, filePath), externalLocals: externalImportLocals(facts.imports),
        isProjectFile: project.isProjectFile, propertyCollector, callableNames, holderNames
      });
      facts.propertyDecls = extractPropertyDecls(entry.sourceFile, filePath);
      facts.propertyRefs = propertyCollector.refs;
      facts.calls = relations.calls;
      facts.heritage = relations.heritage;
      facts.uses = relations.uses;
      facts.diagnostics = (entry.sourceFile.parseDiagnostics ?? []).slice(0, 20).map(diagnostic => ({
        line: entry.sourceFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ').slice(0, 200), kind: 'parse-error'
      }));
      output.set(filePath, facts);
    }
    return { facts: output, session: { project, program, checker, nodeMap, perFile, resolver } };
  },

  /** Cheap import pre-pass used for dependency fingerprints (no AST, no checker). */
  preprocessImports(filePath, content, resolver) {
    const info = ts.preProcessFile(content, true, true);
    const targets = new Set();
    for (const item of info.importedFiles) {
      const { resolved } = resolver.resolve(item.fileName, filePath);
      if (resolved) targets.add(resolved);
    }
    return [...targets];
  },

  /**
   * Find references to one symbol in the given candidate files using the checker.
   * Returns observed reference sites classified by syntactic role.
   */
  findReferences(session, target, candidatePaths, { limit = 200 } = {}) {
    const { program, project, nodeMap } = session;
    const checker = program.getTypeChecker();
    const results = [];
    let truncated = false;
    for (const filePath of candidatePaths) {
      const sourceFile = program.getSourceFile(project.pathToVirtual.get(filePath));
      if (!sourceFile || !sourceFile.text.includes(target.name)) continue;
      const entry = session.perFile.get(filePath);
      const ownerStack = [moduleSymbolId(entry?.language ?? 'typescript', filePath)];
      const visit = node => {
        if (truncated) return;
        const owned = entry?.symbolByNode.get(node)?.id;
        if (owned && !ts.isSourceFile(node)) ownerStack.push(owned);
        if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && node.text === target.name) {
          const isDeclarationName = node.parent && 'name' in node.parent && node.parent.name === node && nodeMap.get(node.parent) === target.id;
          if (!isDeclarationName) {
            const symbol = getTargetSymbol(checker, node);
            const { ids } = declarationTargets(symbol, nodeMap, project.isProjectFile);
            if (ids.includes(target.id)) {
              const parent = node.parent;
              const callParent = parent && ts.isPropertyAccessExpression(parent) && parent.name === node ? parent.parent : parent;
              const role = (callParent && (ts.isCallExpression(callParent) || ts.isNewExpression(callParent)) && (callParent.expression === node || callParent.expression === parent)) ? 'call'
                : parent && (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isExportSpecifier(parent)) ? 'import-export'
                  : parent && (ts.isTypeReferenceNode(parent) || ts.isExpressionWithTypeArguments(parent) || ts.isHeritageClause(parent?.parent)) ? 'type-reference'
                    : parent && ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken ? 'write'
                      : 'read';
              const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
              results.push({ file: filePath, line: position.line + 1, column: position.character + 1, role, from: ownerStack.at(-1), method: 'typescript-checker', evidence: EVIDENCE.STATIC });
              if (results.length >= limit) truncated = true;
            }
          }
        }
        ts.forEachChild(node, visit);
        if (owned && !ts.isSourceFile(node)) ownerStack.pop();
      };
      visit(sourceFile);
      if (truncated) break;
    }
    return { references: results, truncated };
  }
};
