/**
 * Property and field facts for TypeScript / JavaScript.
 *
 * Two kinds of fact:
 *
 *   propertyDecls — field-like declarations found syntactically (no checker),
 *     so base and head revisions can be compared like for like: interface and
 *     type-literal property signatures, class fields and parameter properties,
 *     accessors, `this.x = …` assignments in JavaScript classes, and the
 *     properties of object literals that define a shape of their own (returned,
 *     assigned to a variable, exported). Each has a field key:
 *         <file>#<owner path>.<name>      e.g. src/types.ts#User.userId
 *     The key names a field, not a node: two object literals returned by the
 *     same function share their keys, which is what a rename comparison needs.
 *
 *   propertyRefs — property reads, writes, destructuring, element access and
 *     contextually typed object-literal members, resolved with the checker:
 *       resolution 'resolved'   one project field key (`targets`)
 *                  'ambiguous'  several keys (union receiver, merged declarations)
 *                  'external'   declared only outside the snapshot (lib, packages)
 *                  'unresolved' with `basis`:
 *                      'missing-on-type'  the receiver's type is known and has no
 *                                         such property (strong signal)
 *                      'receiver-untyped' any/unknown/index-signature receiver;
 *                                         only the name is known (name-only)
 *                      'computed-key'     obj[expr] with a non-literal key (dynamic)
 *     `user.userId` and `payment.userId` resolve to different keys when the
 *     receivers have different declared types.
 *
 * Calls are not repeated here: a property access that is the callee of a call
 * is covered by the call facts.
 */
import ts from 'typescript';
import { EVIDENCE, RESOLUTION } from './contract.mjs';

const MAX_TYPE_TEXT = 80;
const MAX_TARGETS = 4;

const nameText = name => {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  return null; // computed names are not fields we can key
};

const OWNER_DECLARATIONS = node => (
  ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isTypeAliasDeclaration(node) ||
  ts.isEnumDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isModuleDeclaration(node) || ts.isFunctionExpression(node)
);

/** Owner path of a field declaration: the chain of named enclosing declarations. */
export function fieldOwner(declaration) {
  const parts = [];
  let current = declaration.parent;
  // A parameter property and `this.x = …` belong to the class, not the constructor.
  if (ts.isParameter(declaration)) current = declaration.parent?.parent;
  if (ts.isBinaryExpression(declaration) || ts.isPropertyAccessExpression(declaration)) {
    const access = ts.isBinaryExpression(declaration) ? declaration.left : declaration;
    if (ts.isPropertyAccessExpression(access) && access.expression.kind === ts.SyntaxKind.ThisKeyword) {
      current = ts.getThisContainer(access, false, false);
      while (current && !ts.isClassLike(current) && !ts.isFunctionDeclaration(current) && !ts.isFunctionExpression(current) && !ts.isSourceFile(current)) current = current.parent;
    } else if (ts.isPropertyAccessExpression(access)) {
      return `${access.expression.getText().slice(0, 60)}`;
    }
  }
  while (current && !ts.isSourceFile(current)) {
    if (OWNER_DECLARATIONS(current)) {
      const name = current.name && ts.isIdentifier(current.name) ? current.name.text : (ts.isClassLike(current) || ts.isFunctionLike(current)) ? anonymousName(current) : null;
      if (name) parts.unshift(name);
    } else if ((ts.isMethodDeclaration(current) || ts.isPropertyAssignment(current) || ts.isPropertyDeclaration(current) || ts.isPropertySignature(current) ||
      ts.isVariableDeclaration(current) || ts.isGetAccessorDeclaration(current) || ts.isSetAccessorDeclaration(current)) && current.name) {
      const name = nameText(current.name);
      if (name) parts.unshift(name);
    } else if (ts.isConstructorDeclaration(current)) parts.unshift('constructor');
    else if (ts.isExportAssignment(current)) parts.unshift('default');
    current = current.parent;
  }
  return parts.join('.') || '<module>';
}

function anonymousName(node) {
  // `const f = function () {}` / `const C = class {}`: the variable names it.
  if (node.parent && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) return null; // the variable is added by the walk
  return ts.isClassLike(node) ? '<class>' : null;
}

export const fieldKey = (filePath, owner, name) => `${filePath}#${owner}.${name}`;

/** Whether an object literal defines a shape of its own (as opposed to configuring a call). */
function shapeDefiningLiteral(literal) {
  let node = literal;
  let parent = node.parent;
  while (parent && (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression?.(parent) || ts.isTypeAssertionExpression(parent))) { node = parent; parent = parent.parent; }
  if (!parent) return false;
  // A literal checked against a declared type fills that type's fields; it declares none of its own.
  if (node !== literal && (ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node) || ts.isTypeAssertionExpression(node))) return false;
  if (ts.isReturnStatement(parent)) return !ts.getContainingFunction(parent)?.type;
  if (ts.isArrowFunction(parent) && parent.body === node) return !parent.type;
  if (ts.isVariableDeclaration(parent) && parent.initializer === node) return !parent.type;
  if (ts.isExportAssignment(parent)) return true;
  if (ts.isPropertyAssignment(parent) && parent.initializer === node && ts.isObjectLiteralExpression(parent.parent)) return shapeDefiningLiteral(parent.parent);
  if (ts.isBinaryExpression(parent) && parent.right === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return true;
  return false;
}

/** Syntactic field declarations of one file (same function for base and head). */
export function extractPropertyDecls(sourceFile, filePath) {
  const decls = [];
  const lineCol = node => {
    const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    return { line: position.line + 1, column: position.character + 1 };
  };
  const typeText = node => node?.type ? node.type.getText(sourceFile).replace(/\s+/g, ' ').slice(0, MAX_TYPE_TEXT) : null;
  const initText = node => node?.initializer ? node.initializer.getText(sourceFile).replace(/\s+/g, ' ').slice(0, MAX_TYPE_TEXT) : null;
  const add = (node, nameNode, kind, extra = {}) => {
    const name = nameText(nameNode);
    if (!name) return;
    const owner = fieldOwner(node);
    decls.push({ key: fieldKey(filePath, owner, name), name, owner, kind, ...lineCol(nameNode), ...extra });
  };
  const seenThisFields = new Set();
  const visit = node => {
    if (ts.isPropertySignature(node)) add(node, node.name, ts.isTypeLiteralNode(node.parent) ? 'type-literal-property' : 'interface-property', { type: typeText(node), optional: !!node.questionToken });
    else if (ts.isPropertyDeclaration(node) && !(node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)))) add(node, node.name, 'class-field', { type: typeText(node), init: initText(node), optional: !!node.questionToken });
    else if (ts.isParameter(node) && ts.isConstructorDeclaration(node.parent) && ts.getModifiers?.(node)?.some(m => [ts.SyntaxKind.PublicKeyword, ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.ReadonlyKeyword].includes(m.kind))) add(node, node.name, 'parameter-property', { type: typeText(node) });
    else if ((ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) && node.parent && (ts.isClassLike(node.parent) || ts.isObjectLiteralExpression(node.parent))) add(node, node.name, 'accessor');
    else if (ts.isObjectLiteralExpression(node) && shapeDefiningLiteral(node)) {
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property)) add(property, property.name, 'object-literal-property', { init: initText(property) });
        else if (ts.isShorthandPropertyAssignment(property)) add(property, property.name, 'object-literal-property', { init: property.name.text });
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && node.left.expression.kind === ts.SyntaxKind.ThisKeyword) {
      // JavaScript classes declare fields by assignment; first assignment per owner counts.
      const owner = fieldOwner(node);
      const name = node.left.name.text;
      if (!seenThisFields.has(`${owner}.${name}`)) {
        seenThisFields.add(`${owner}.${name}`);
        decls.push({ key: fieldKey(filePath, owner, name), name, owner, kind: 'this-assignment', ...lineCol(node.left.name), init: node.right.getText(sourceFile).replace(/\s+/g, ' ').slice(0, MAX_TYPE_TEXT) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return decls;
}

const FIELD_FLAGS = ts.SymbolFlags.Property | ts.SymbolFlags.GetAccessor | ts.SymbolFlags.SetAccessor | ts.SymbolFlags.Method;
const NOT_FIELD_FLAGS = ts.SymbolFlags.Module | ts.SymbolFlags.Alias | ts.SymbolFlags.Function | ts.SymbolFlags.Class | ts.SymbolFlags.Enum | ts.SymbolFlags.EnumMember | ts.SymbolFlags.Variable;

/**
 * A collector called for every node during the checker-backed walk.
 * @returns {{ visit(node, owner): void, refs: object[] }}
 */
export function propertyRefCollector(sourceFile, { checker, pathOf, isProjectFile }) {
  const refs = [];
  const position = node => {
    const at = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    return { line: at.line + 1, column: at.character + 1 };
  };
  const typeString = type => {
    try { return checker.typeToString(type).slice(0, MAX_TYPE_TEXT); } catch { return null; }
  };
  const keysOf = symbol => {
    const keys = new Set();
    let outside = false;
    for (const declaration of symbol?.declarations ?? []) {
      const declFile = declaration.getSourceFile();
      if (!isProjectFile(declFile.fileName)) { outside = true; continue; }
      const name = symbol.escapedName !== undefined ? ts.unescapeLeadingUnderscores(symbol.escapedName) : symbol.name;
      keys.add(fieldKey(pathOf(declFile), fieldOwner(declaration), name));
    }
    return { keys: [...keys], outside };
  };
  // What a receiver type says when the property is not found on it.
  const receiverVerdict = type => {
    if (!type) return { basis: 'receiver-untyped' };
    const flags = type.flags;
    if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter | ts.TypeFlags.Never)) return { basis: 'receiver-untyped' };
    if (type.isUnion?.() && type.types.some(member => member.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter))) return { basis: 'receiver-untyped' };
    try { if (checker.getIndexInfosOfType(type).length) return { basis: 'receiver-untyped', receiverType: typeString(type), indexSignature: true }; } catch { /* ignore */ }
    return { basis: 'missing-on-type', receiverType: typeString(type) };
  };
  const record = (node, name, access, owner, symbol, receiverType) => {
    const base = { from: owner, name, ...position(node), access };
    if (symbol) {
      if ((symbol.flags & NOT_FIELD_FLAGS) && !(symbol.flags & FIELD_FLAGS)) return; // module member, namespace export, enum member…
      if (!(symbol.flags & FIELD_FLAGS) && !(symbol.flags & ts.SymbolFlags.Transient)) return;
      const { keys, outside } = keysOf(symbol);
      if (keys.length === 1) refs.push({ ...base, resolution: RESOLUTION.RESOLVED, targets: keys, evidence: EVIDENCE.STATIC });
      else if (keys.length > 1) refs.push({ ...base, resolution: RESOLUTION.AMBIGUOUS, targets: keys.slice(0, MAX_TARGETS), ...(keys.length > MAX_TARGETS ? { moreTargets: keys.length - MAX_TARGETS } : {}), evidence: EVIDENCE.STATIC });
      else if (outside) refs.push({ ...base, resolution: RESOLUTION.EXTERNAL, evidence: EVIDENCE.STATIC });
      return;
    }
    const verdict = receiverVerdict(receiverType);
    refs.push({ ...base, resolution: RESOLUTION.UNRESOLVED, ...verdict, evidence: verdict.basis === 'missing-on-type' ? EVIDENCE.STATIC : EVIDENCE.HEURISTIC });
  };
  const safe = fn => { try { return fn(); } catch { return undefined; } };
  const accessKind = node => {
    let current = node;
    let parent = node.parent;
    while (parent && (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent))) { current = parent; parent = parent.parent; }
    if (!parent) return 'read';
    if (ts.isBinaryExpression(parent) && parent.left === current) {
      const op = parent.operatorToken.kind;
      if (op === ts.SyntaxKind.EqualsToken) return 'write';
      if (op >= ts.SyntaxKind.FirstCompoundAssignment && op <= ts.SyntaxKind.LastCompoundAssignment) return 'read-write';
    }
    if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator)) return 'read-write';
    if (ts.isDeleteExpression(parent)) return 'delete';
    return 'read';
  };
  const isCallee = node => {
    let current = node;
    let parent = node.parent;
    while (parent && (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent))) { current = parent; parent = parent.parent; }
    return !!parent && (ts.isCallExpression(parent) || ts.isNewExpression(parent) || ts.isTaggedTemplateExpression(parent)) && (parent.expression === current || parent.tag === current);
  };
  const visit = (node, owner) => {
    if (ts.isPropertyAccessExpression(node) && !isCallee(node)) {
      // Skip the left side of `this.x = …` declarations in JS? No: they are writes and stay.
      const symbol = safe(() => checker.getSymbolAtLocation(node.name));
      const receiver = symbol ? null : safe(() => checker.getTypeAtLocation(node.expression));
      // Namespaces/modules: `ns.member` where the receiver is a module symbol is an import, not a field.
      if (!symbol) {
        const receiverSymbol = safe(() => checker.getSymbolAtLocation(node.expression));
        if (receiverSymbol && (receiverSymbol.flags & (ts.SymbolFlags.Module | ts.SymbolFlags.Enum | ts.SymbolFlags.Alias))) return;
      }
      record(node.name, node.name.text, accessKind(node), owner, symbol, receiver);
    } else if (ts.isElementAccessExpression(node) && !isCallee(node)) {
      const argument = node.argumentExpression;
      if (argument && (ts.isStringLiteralLike(argument) || ts.isNumericLiteral(argument))) {
        if (ts.isNumericLiteral(argument)) return;
        const symbol = safe(() => checker.getSymbolAtLocation(argument));
        const receiver = symbol ? null : safe(() => checker.getTypeAtLocation(node.expression));
        record(argument, argument.text, accessKind(node) === 'read' ? 'element-read' : `element-${accessKind(node)}`, owner, symbol, receiver);
      } else if (argument) {
        // Dynamic key: only worth recording when the receiver has a project-declared shape.
        const receiver = safe(() => checker.getTypeAtLocation(node.expression));
        const declaration = receiver?.symbol?.declarations?.[0] ?? receiver?.aliasSymbol?.declarations?.[0];
        if (!declaration || !isProjectFile(declaration.getSourceFile().fileName)) return;
        if (receiver.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return;
        refs.push({ from: owner, name: null, ...position(node), access: 'computed', key: argument.getText(sourceFile).slice(0, 60), resolution: RESOLUTION.UNRESOLVED, basis: 'computed-key', receiverType: typeString(receiver), evidence: EVIDENCE.OBSERVED });
      }
    } else if (ts.isBindingElement(node) && node.parent && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {
      const nameNode = node.propertyName ?? node.name;
      const name = ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode) ? nameNode.text : null;
      if (!name) return;
      const patternType = safe(() => checker.getTypeAtLocation(node.parent));
      const property = patternType && !(patternType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) ? safe(() => checker.getPropertyOfType(patternType, name)) : undefined;
      record(nameNode, name, 'destructure', owner, property, patternType);
    } else if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ts.isObjectLiteralExpression(node.parent)) {
      const name = nameText(node.name);
      if (!name) return;
      const contextual = safe(() => checker.getContextualType(node.parent));
      if (!contextual || (contextual.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) return; // the literal declares its own shape
      const declaration = contextual.symbol?.declarations?.[0] ?? contextual.aliasSymbol?.declarations?.[0] ?? (contextual.isUnion?.() ? contextual.types.find(t => t.symbol?.declarations?.length)?.symbol.declarations[0] : undefined);
      if (!declaration || !isProjectFile(declaration.getSourceFile().fileName)) return; // library option bags are not project fields
      const property = safe(() => checker.getPropertyOfType(contextual, name));
      if (property && property.declarations?.some(decl => decl === node)) return; // the contextual type is the literal itself
      record(node.name, name, ts.isShorthandPropertyAssignment(node) ? 'shorthand' : 'object-literal', owner, property, contextual);
    }
  };
  return { visit, refs };
}
