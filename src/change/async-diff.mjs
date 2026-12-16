/**
 * Async behaviour changes between the base and head versions of changed
 * TypeScript/JavaScript functions.
 *
 * For each modified function both versions are parsed and their call sites
 * compared (nested functions excluded, except callbacks passed to iteration
 * methods). A call to the same callee that was awaited on base and is not on
 * head, an await that left a try block, a function that became (or stopped
 * being) async, and an awaited loop that became an async callback are reported
 * with the old and new behaviour, the try/catch/finally context, callers and
 * reaching tests.
 *
 * Classification is about behaviour, not correctness:
 *   behavioural-change  the language semantics differ (e.g. a rejection that a
 *                       catch handled on base now escapes it);
 *   possible-change     depends on how the value is used or on timing;
 *   likely-equivalent   `return await f()` → `return f()` outside any try: the
 *                       caller observes the same result (stack traces and one
 *                       microtask tick aside). Listed so the reviewer can see it
 *                       was considered, not flagged.
 * Whether a change is intended is the reviewer's call.
 */
import ts from 'typescript';
import { scriptKindFor } from '../parser.mjs';
import { EVIDENCE } from '../languages/contract.mjs';

export const ASYNC_CHANGES_SCHEMA = 'causalloom.async-changes.v1';
const ITERATION_METHODS = new Set(['forEach', 'map', 'filter', 'reduce', 'some', 'every', 'flatMap', 'find']);
const LOOPS = new Set([ts.SyntaxKind.ForStatement, ts.SyntaxKind.ForOfStatement, ts.SyntaxKind.ForInStatement, ts.SyntaxKind.WhileStatement, ts.SyntaxKind.DoStatement]);

function functionAt(sourceFile, startLine, endLine) {
  let found = null;
  const lineOf = pos => sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
  const visit = node => {
    if (found) return;
    const start = lineOf(node.getStart(sourceFile));
    const end = lineOf(node.getEnd());
    if (end < startLine || start > endLine) return;
    if (start === startLine && end === endLine) {
      if (ts.isFunctionLike(node) && node.body) { found = node; return; }
      if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) && node.initializer && ts.isFunctionLike(node.initializer)) { found = node.initializer; return; }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

const isAsync = fn => !!fn && (ts.getModifiers?.(fn) ?? []).some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword);
const calleeKey = (call, sourceFile) => call.expression.getText(sourceFile).replace(/\s+/g, '').replace(/\?\./g, '.').slice(0, 120);
const memberOf = call => (ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : ts.isIdentifier(call.expression) ? call.expression.text : null);

/** Try/catch/finally context of a node within its function. */
function tryContextOf(node, fn, sourceFile) {
  let child = node;
  let current = node.parent;
  const lineOf = n => sourceFile.getLineAndCharacterOfPosition(n.getStart(sourceFile)).line + 1;
  while (current && current !== fn) {
    if (ts.isTryStatement(current) && current.tryBlock === child) {
      return { kind: current.catchClause ? (current.finallyBlock ? 'try-catch-finally' : 'try-catch') : 'try-finally', tryLine: lineOf(current), ...(current.catchClause ? { catchLine: lineOf(current.catchClause) } : {}), ...(current.finallyBlock ? { finallyLine: lineOf(current.finallyBlock) - 0 } : {}) };
    }
    if (ts.isCatchClause(current)) return { kind: 'in-catch', catchLine: lineOf(current) };
    if (ts.isTryStatement(current) && current.finallyBlock === child) return { kind: 'in-finally', finallyLine: lineOf(current.finallyBlock) };
    child = current;
    current = current.parent;
  }
  return { kind: 'none' };
}

function inLoop(node, fn) {
  for (let current = node.parent; current && current !== fn; current = current.parent) if (LOOPS.has(current.kind)) return true;
  return false;
}

function consumption(call) {
  let node = call;
  let parent = node.parent;
  while (parent && (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent))) { node = parent; parent = parent.parent; }
  if (!parent) return 'other';
  if (ts.isAwaitExpression(parent)) {
    let outer = parent;
    let above = outer.parent;
    while (above && ts.isParenthesizedExpression(above)) { outer = above; above = above.parent; }
    if (above && ts.isReturnStatement(above)) return 'return-await';
    return 'await';
  }
  if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === node)) return 'return';
  if (ts.isPropertyAccessExpression(parent) && ['then', 'catch', 'finally'].includes(parent.name.text)) return 'chained';
  if (ts.isVoidExpression(parent)) return 'void';
  if (ts.isExpressionStatement(parent)) return 'statement';
  if (ts.isVariableDeclaration(parent) || (ts.isBinaryExpression(parent) && parent.right === node)) return 'assigned';
  if (ts.isArrayLiteralExpression(parent) || ts.isCallExpression(parent)) return 'argument';
  return 'other';
}

/** Call sites of a function body (nested functions excluded; iteration callbacks noted). */
function callSites(fn, sourceFile) {
  const sites = [];
  const lineOf = n => sourceFile.getLineAndCharacterOfPosition(n.getStart(sourceFile)).line + 1;
  const visit = (node, callback) => {
    if (node !== fn && ts.isFunctionLike(node)) {
      // Callback of arr.forEach(async x => …): its awaits do not suspend the outer function.
      const parentCall = node.parent && ts.isCallExpression(node.parent) ? node.parent : null;
      const method = parentCall ? memberOf(parentCall) : null;
      if (parentCall && ITERATION_METHODS.has(method) && node.body) ts.forEachChild(node, child => visit(child, { method, async: isAsync(node), line: lineOf(node) }));
      return;
    }
    if (ts.isCallExpression(node) && node.expression.kind !== ts.SyntaxKind.ImportKeyword) {
      const kind = consumption(node);
      sites.push({
        key: calleeKey(node, sourceFile), member: memberOf(node), argCount: node.arguments.length, line: lineOf(node),
        text: sourceFile.text.split('\n')[lineOf(node) - 1]?.trim().slice(0, 200) ?? '',
        consumption: kind, awaited: kind === 'await' || kind === 'return-await', inLoop: inLoop(node, fn),
        tryContext: callback ? { kind: 'callback' } : tryContextOf(node, fn, sourceFile), ...(callback ? { callback } : {})
      });
    }
    ts.forEachChild(node, child => visit(child, callback));
  };
  ts.forEachChild(fn, child => visit(child, null));
  return sites;
}

const lineOf = (sourceFile, node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

/** Function expressions/arrows inside a function that are not iteration callbacks (those are handled as callbacks). */
function nestedFunctions(fn) {
  const found = [];
  const visit = node => {
    if (node !== fn && ts.isFunctionLike(node) && node.body) {
      const parentCall = node.parent && ts.isCallExpression(node.parent) ? node.parent : null;
      if (!(parentCall && ITERATION_METHODS.has(memberOf(parentCall)))) found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(fn, visit);
  return found;
}

function parse(filePath, content) {
  return ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKindFor(filePath));
}

/** Pair base and head call sites by callee text, then by member name and argument count. */
function pairSites(baseSites, headSites) {
  const pairs = [];
  const used = new Set();
  const take = (site, predicate) => {
    const index = headSites.findIndex((candidate, i) => !used.has(i) && predicate(candidate));
    if (index < 0) return null;
    used.add(index);
    return headSites[index];
  };
  for (const site of baseSites) {
    const match = take(site, candidate => candidate.key === site.key && candidate.argCount === site.argCount)
      ?? take(site, candidate => candidate.key === site.key)
      ?? (site.member ? take(site, candidate => candidate.member === site.member && candidate.argCount === site.argCount) : null);
    pairs.push([site, match]);
  }
  return pairs;
}

const describeTry = ctx => (ctx.kind === 'none' ? 'not inside a try block' : ctx.kind === 'callback' ? 'inside a callback' : `inside the try block of a ${ctx.kind} (try line ${ctx.tryLine}${ctx.catchLine ? `, catch line ${ctx.catchLine}` : ''}${ctx.finallyLine ? `, finally line ${ctx.finallyLine}` : ''})`);

function classifyPair(base, head) {
  if (!head) return null;
  const protectedBase = ['try-catch', 'try-catch-finally', 'try-finally'].includes(base.tryContext.kind);
  if (base.awaited && !head.awaited) {
    if (head.consumption === 'return') {
      if (['try-catch', 'try-catch-finally', 'try-finally'].includes(head.tryContext.kind)) {
        return {
          kind: 'return-await-removed-in-try', classification: 'behavioural-change',
          oldBehaviour: `\`${base.text}\`: the function waits for ${base.key}(); a rejection is thrown inside the try block${head.tryContext.catchLine ? ` and handled by the catch on line ${head.tryContext.catchLine}` : ''}${head.tryContext.finallyLine ? `; finally runs after the promise settles` : ''}.`,
          newBehaviour: `\`${head.text}\`: the promise is returned without waiting; a rejection skips ${head.tryContext.catchLine ? `the catch on line ${head.tryContext.catchLine}` : 'the try block'} and reaches the caller${head.tryContext.finallyLine ? `; finally runs before the promise settles` : ''}.`,
          assumptions: ['The callee can reject (or throw asynchronously).'], unknowns: ['Whether callers handle the rejection that now reaches them.']
        };
      }
      return {
        kind: 'return-await-removed', classification: 'likely-equivalent',
        oldBehaviour: `\`${base.text}\` outside any try block.`, newBehaviour: `\`${head.text}\`: the caller receives the same settled value or rejection.`,
        assumptions: ['No try/finally or `using` resource in this function depends on the promise settling first.'], unknowns: ['Async stack traces lose this frame; resolution happens one tick earlier.']
      };
    }
    if (head.consumption === 'statement') {
      return {
        kind: 'await-removed-floating', classification: 'behavioural-change',
        oldBehaviour: `\`${base.text}\`: the function waited for ${base.key}() and its rejection propagated${protectedBase ? ` into the ${base.tryContext.kind}` : ''}.`,
        newBehaviour: `\`${head.text}\`: the promise is neither awaited, returned nor chained; the function continues before it settles and a rejection is unhandled.`,
        assumptions: [`${base.key}() returns a promise.`], unknowns: ['Whether later statements depend on its completion.']
      };
    }
    if (head.consumption === 'assigned' || head.consumption === 'argument' || head.consumption === 'other') {
      return {
        kind: 'await-removed-value-is-promise', classification: 'possible-change',
        oldBehaviour: `\`${base.text}\`: the awaited value was used.`, newBehaviour: `\`${head.text}\`: the promise itself is used; unless it is awaited later (e.g. Promise.all), consumers see a Promise.`,
        assumptions: [`${base.key}() returns a promise.`], unknowns: ['Whether the promise is awaited further down (this compares call sites, not data flow).']
      };
    }
    if (head.consumption === 'chained') {
      return { kind: 'await-replaced-by-chain', classification: 'possible-change', oldBehaviour: `\`${base.text}\` awaited.`, newBehaviour: `\`${head.text}\`: handled with .then/.catch; the function no longer waits unless the chain is awaited or returned.`, assumptions: [], unknowns: ['Whether the chain itself is awaited or returned.'] };
    }
  }
  if (base.awaited && head.awaited && protectedBase && head.tryContext.kind === 'none') {
    return { kind: 'await-left-try', classification: 'behavioural-change', oldBehaviour: `\`${base.text}\` ${describeTry(base.tryContext)}.`, newBehaviour: `\`${head.text}\` is no longer inside a try block: its rejection propagates to the caller.`, assumptions: ['The callee can reject.'], unknowns: ['Whether an outer caller handles the error.'] };
  }
  if (base.awaited && base.inLoop && !base.callback && head.callback && head.callback.async && ['forEach'].includes(head.callback.method)) {
    return { kind: 'awaited-loop-became-async-callback', classification: 'behavioural-change', oldBehaviour: `\`${base.text}\` awaited inside a loop: iterations run one after another and the function waits for all of them.`, newBehaviour: `\`${head.text}\` inside an async ${head.callback.method} callback (line ${head.callback.line}): ${head.callback.method} ignores the returned promises, so the function continues before they settle and rejections are unhandled.`, assumptions: [], unknowns: ['Whether completion order matters to the caller.'] };
  }
  if (base.awaited && base.inLoop && !base.callback && head.callback?.method === 'map' && head.callback.async) {
    return { kind: 'sequential-to-concurrent', classification: 'possible-change', oldBehaviour: `\`${base.text}\` awaited one at a time in a loop.`, newBehaviour: `\`${head.text}\` in an async map callback (line ${head.callback.line}): calls start concurrently; ordering and load characteristics change.`, assumptions: ['The map result is awaited (e.g. Promise.all).'], unknowns: ['Whether the callee tolerates concurrent calls.'] };
  }
  return null;
}

/**
 * @param {{ changeSet: object, index: CodeIndex, limits?: object }} options
 */
export function analyzeAsyncChanges({ changeSet, index, limits = {} }) {
  const { maxFunctions = 400, maxResults = 60, maxCallers = 5 } = limits;
  const started = performance.now();
  const baseContents = changeSet.baseContents ?? new Map();
  const results = [];
  const considered = { functions: 0, skipped: 0 };
  const parsedBase = new Map();
  const parsedHead = new Map();
  const changedFiles = new Set(changeSet.files.map(file => file.path));
  const candidates = changeSet.symbols.filter(symbol => ['modified', 'interface-changed', 'moved-and-changed'].includes(symbol.status) && ['typescript', 'javascript'].includes(symbol.language) && symbol.old && symbol.new && ['function', 'method', 'constructor', 'getter', 'setter'].includes(symbol.kind));
  for (const symbol of candidates) {
    if (considered.functions >= maxFunctions) { considered.skipped++; continue; }
    considered.functions++;
    const baseText = baseContents.get(symbol.old.file);
    const headText = index.snapshot.contents[symbol.file];
    if (typeof baseText !== 'string' || typeof headText !== 'string') continue;
    if (!parsedBase.has(symbol.old.file)) parsedBase.set(symbol.old.file, parse(symbol.old.file, baseText));
    if (!parsedHead.has(symbol.file)) parsedHead.set(symbol.file, parse(symbol.file, headText));
    const baseFn = functionAt(parsedBase.get(symbol.old.file), symbol.old.lines[0], symbol.old.lines[1]);
    const headFn = functionAt(parsedHead.get(symbol.file), symbol.new.lines[0], symbol.new.lines[1]);
    if (!baseFn || !headFn) continue;
    const found = [];
    if (isAsync(baseFn) !== isAsync(headFn)) {
      const nowAsync = isAsync(headFn);
      found.push({
        kind: nowAsync ? 'became-async' : 'no-longer-async', classification: 'behavioural-change',
        oldBehaviour: nowAsync ? 'Returned its value directly; exceptions were thrown synchronously to the caller.' : 'Returned a Promise; exceptions became rejections.',
        newBehaviour: nowAsync ? 'Returns a Promise; exceptions become rejections. Callers that use the result without await get a Promise.' : 'Returns its value directly; exceptions are thrown synchronously. Callers that chain .then on the result break.',
        base: { line: symbol.old.lines[0] }, head: { line: symbol.new.lines[0] }, tryContext: null,
        assumptions: [], unknowns: ['Callers outside the snapshot.']
      });
    }
    // The function itself, then nested functions that are not symbols of their own, paired in source order.
    const baseNested = nestedFunctions(baseFn);
    const headNested = nestedFunctions(headFn);
    const bodies = [[baseFn, headFn, null]];
    if (baseNested.length === headNested.length) baseNested.forEach((node, i) => bodies.push([node, headNested[i], lineOf(parsedHead.get(symbol.file), headNested[i])]));
    for (const [baseBody, headBody, nestedLine] of bodies) {
      const pairs = pairSites(callSites(baseBody, parsedBase.get(symbol.old.file)), callSites(headBody, parsedHead.get(symbol.file)));
      for (const [base, head] of pairs) {
        const verdict = classifyPair(base, head);
        if (verdict) found.push({ ...verdict, ...(nestedLine ? { nestedFunctionLine: nestedLine } : {}), callee: base.key, base: { line: base.line, code: base.text, consumption: base.consumption, tryContext: base.tryContext }, head: { line: head.line, code: head.text, consumption: head.consumption, tryContext: head.tryContext } });
      }
    }
    if (baseNested.length !== headNested.length) found.notes = [`Nested functions differ in number (${baseNested.length} → ${headNested.length}); they were not compared.`];
    if (!found.length) continue;
    // Callers and reaching tests of the function, for every result.
    const callers = index.callers(symbol.id, { limit: 200, includeNameOnly: false })?.items ?? [];
    const callerFacts = callers.map(site => {
      const call = (index.callsOut.get(site.from) ?? []).map(ref => index.call(ref)).find(item => item.line === site.line && (item.to === symbol.id || item.candidates?.includes(symbol.id)));
      return { file: site.file, line: site.line, from: index.brief(site.from)?.qualifiedName ?? null, consumption: call?.consumption ?? null, tryContext: call?.tryContext ?? null, fileStatus: changedFiles.has(site.file) ? 'changed-in-this-diff' : 'unchanged', test: index.symbols.get(site.from)?.role === 'test', resolution: site.resolution };
    });
    const { nodes } = index.transitiveCallers([symbol.id], { maxDepth: 3, maxNodes: 200 });
    const tests = [...nodes].filter(([id]) => index.symbols.get(id)?.role === 'test').map(([id, info]) => ({ test: index.symbols.get(id).qualifiedName, file: index.symbols.get(id).file, depth: info.depth })).slice(0, 8);
    for (const item of found) {
      if (results.length >= maxResults) break;
      results.push({
        symbol: { id: symbol.id, qualifiedName: symbol.qualifiedName, file: symbol.file },
        ...item,
        ...(found.notes ? { notes: found.notes } : {}),
        callers: { total: callers.length, unchanged: callerFacts.filter(c => c.fileStatus === 'unchanged').length, items: callerFacts.slice(0, maxCallers), ...(item.kind === 'became-async' ? { usingResultWithoutAwait: callerFacts.filter(c => ['assigned', 'condition', 'argument', 'other'].includes(c.consumption)).length } : {}), ...(item.kind === 'no-longer-async' ? { chainingResult: callerFacts.filter(c => c.consumption === 'chained').length } : {}) },
        tests: { reaching: tests.length, items: tests, basis: 'resolved callers up to 3 levels whose file is a test' },
        evidence: EVIDENCE.OBSERVED, method: 'base and head function ASTs compared call site by call site'
      });
    }
  }
  const counts = {};
  for (const item of results) counts[item.classification] = (counts[item.classification] ?? 0) + 1;
  return {
    schema: ASYNC_CHANGES_SCHEMA, results, counts, considered,
    notes: [
      'Call sites are paired by callee text (then member name and argument count); a callee renamed in the same change can go unpaired.',
      'Whether the callee actually returns a promise is not checked for every pair: assumptions say so where it matters.',
      ...(considered.skipped ? [`${considered.skipped} changed function(s) not compared (limit ${maxFunctions}).`] : [])
    ],
    interpretation: 'These are behaviour changes, not bugs: an intentional Promise return can be correct. likely-equivalent items are listed to show they were considered.',
    elapsedMs: Math.round(performance.now() - started)
  };
}
