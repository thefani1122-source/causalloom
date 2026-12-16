/**
 * Focused investigations.
 *
 * Each concern gathers evidence relevant to one review question about a set
 * of symbols, labels every item with its evidence class and location, and
 * lists what it could not determine. None of them returns a verdict: they
 * are inputs to the reviewing model's reasoning.
 *
 *   test-coverage      – which tests statically reach the targets, and how
 *   api-compatibility  – signature/parameter changes vs. every resolved call site
 *   error-handling     – throw sites, try/catch shape, floating promises at call sites
 *   side-effects       – effect call sites reachable from the targets (DB, network, FS, queues, processes)
 *   idempotency        – side effects plus transaction/uniqueness/idempotency markers and retry callers
 *   concurrency        – read → await → write on shared state inside the targets; concurrent entry points
 *   data-flow          – source-to-effect candidates from the taint engine that touch the targets
 */
import ts from 'typescript';
import { EVIDENCE, RESOLUTION } from '../languages/contract.mjs';
import { numberedLines } from '../context/packets.mjs';
import { scriptKindFor } from '../parser.mjs';

export const CONCERNS = ['test-coverage', 'api-compatibility', 'field-consumers', 'async-behaviour', 'semantic-resolution', 'error-handling', 'side-effects', 'idempotency', 'concurrency', 'data-flow'];

// String-level effect recognizers for call sites (heuristic by construction).
const EFFECT_PATTERNS = [
  ['database-write', /^(?:insert|insertMany|insertOne|upsert|update|updateOne|updateMany|delete|deleteOne|deleteMany|create|createMany|save|remove|destroy|bulkWrite|findOneAndUpdate|findOneAndDelete|increment|decrement|executeRaw|\$executeRaw|\$executeRawUnsafe|truncate)$/i, /(?:^|[._$])(?:db|database|prisma|sequelize|knex|drizzle|supabase|sql|orm|repo|repository|model|collection|table|tx|trx|transaction|manager|em|entityManager|session|cursor|conn|connection|client|store|dao)\b|Repository\b|Model\b/i],
  ['database-query', /^(?:query|execute|raw|exec|executemany|\$queryRaw)$/i, /(?:^|[._$])(?:db|database|sql|knex|pool|conn|connection|client|cursor|session|tx|trx|manager)\b/i],
  ['network', /^(?:fetch|request|get|post|put|patch|delete|send|urlopen|sendRequest)$/i, /^(?:fetch|axios|http|https|got|superagent|requests|httpx|client|httpClient|this\.httpService|this\.http|aiohttp|reqwest|ky)\b/i],
  ['file-write', /^(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|unlink|unlinkSync|rm|rmSync|rename|renameSync|mkdir|mkdirSync|write_text|write_bytes|remove|rmtree)$/i, /^(?:fs|fsp|fs\/promises|promises|path|Path|shutil|os|std::fs)\b/i],
  ['queue-publish', /^(?:publish|emit|send|sendMessage|enqueue|add|produce|dispatch|delay|apply_async|basic_publish)$/i, /(?:queue|bus|producer|publisher|broker|kafka|rabbit|amqp|sqs|sns|pubsub|channel|emitter|eventBus|eventEmitter|bull|celery|client)\b/i],
  ['process-execution', /^(?:exec|execSync|spawn|spawnSync|execFile|fork|run|Popen|check_output|call|system)$/i, /^(?:child_process|cp|subprocess|os|Command|shell)\b/i]
];
const TRANSACTION_RE = /(?:\$transaction|\btransaction\b|\bbeginTransaction\b|\bstartTransaction\b|\bwithTransaction\b|\batomic\b|BEGIN\b|\bcommit\b|\brollback\b|\bsavepoint\b|@Transactional|\.begin\()/i;
const IDEMPOTENCY_RE = /(?:idempoten\w*|dedup\w*|already(?:Processed|Handled|Exists)|processedEvents?|eventId|messageId|requestId|ON CONFLICT|onConflict\w*|ignoreDuplicates|\bupsert|\bunique(?:Constraint|Index)?\b|insertOrIgnore|INSERT OR IGNORE|get_or_create|findOrCreate|setnx|SET\s+\S+\s+NX|ifNotExists|if_not_exists|version\s*[=:]|optimistic)/i;
const RETRY_RE = /(?:retry|retries|backoff|attempts?|redeliver|requeue|nack|withRetry|p-retry|tenacity|exponential)/i;

/** Declared asynchronous: `async`, or a TypeScript return annotation of Promise/PromiseLike. */
const returnsPromise = symbol => !!symbol && (symbol.async || /\)\s*:\s*(?:Promise|PromiseLike)\s*</.test(symbol.signature ?? ''));

/**
 * Every evidence item has a kind, so directly observed syntax is never mixed up with an
 * inferred bug risk:
 * - observation: source text or syntax at the cited span (evidence: observed-source-fact);
 * - relation: a compiler- or binding-derived relationship (static-derived, or heuristic for
 *   syntactic languages);
 * - pattern: a name or text pattern match whose meaning is a guess (heuristic-inference);
 * - risk: an inferred possibility of a bug, built from the items above. It is never observed;
 *   `assumes` lists what would have to be true and was not established, `wouldRefute` what
 *   would rule it out.
 */
export const EVIDENCE_KIND = Object.freeze({ OBSERVATION: 'observation', RELATION: 'relation', PATTERN: 'pattern', RISK: 'risk' });
const KINDS = new Set(Object.values(EVIDENCE_KIND));
const DEFAULT_KIND = { [EVIDENCE.OBSERVED]: EVIDENCE_KIND.OBSERVATION, [EVIDENCE.STATIC]: EVIDENCE_KIND.RELATION, [EVIDENCE.HEURISTIC]: EVIDENCE_KIND.PATTERN };
const KIND_LEGEND = {
  observation: 'source text or syntax at the cited lines; checkable by reading them',
  relation: 'a relationship derived by the compiler or by bindings (see each item\'s evidence and resolution)',
  pattern: 'a name or text pattern match; its meaning is a guess',
  risk: 'an inferred possibility of a bug, not an observation; see assumes and wouldRefute'
};
const countKinds = items => items.reduce((counts, item) => ({ ...counts, [item.kind]: (counts[item.kind] ?? 0) + 1 }), {});

function classifyEffect(call) {
  const member = call.member ?? '';
  const receiver = call.receiver ?? '';
  const name = call.name ?? '';
  for (const [kind, methodRe, receiverRe] of EFFECT_PATTERNS) {
    if (!methodRe.test(member)) continue;
    if (kind === 'network' && !call.receiver && /^(?:fetch|urlopen)$/.test(member)) return kind;
    if (receiverRe.test(receiver) || receiverRe.test(name)) return kind;
  }
  return null;
}

/** Effect-like call sites in the targets and their resolved callees (bounded BFS). */
export function effectSitesReachable(index, symbolIds, { maxDepth = 2, limit = 40 } = {}) {
  const sites = [];
  const visited = new Set(symbolIds);
  let frontier = [...symbolIds].map(id => ({ id, depth: 0, chain: [id] }));
  while (frontier.length && sites.length < limit) {
    const next = [];
    for (const { id, depth, chain } of frontier) {
      for (const ref of index.callsOut.get(id) ?? []) {
        const call = index.call(ref);
        const effect = classifyEffect(call);
        if (effect && sites.length < limit) {
          sites.push({ effect, call: call.name, file: ref.file, line: call.line, inSymbol: index.brief(id).qualifiedName, depth, via: chain.map(item => index.brief(item).qualifiedName), consumption: call.consumption, tryContext: call.tryContext, resolution: call.resolution, evidence: EVIDENCE.HEURISTIC, basis: 'method and receiver name pattern' });
        }
        if (call.to && depth < maxDepth && !visited.has(call.to) && index.symbols.get(call.to)?.role !== 'test') {
          visited.add(call.to);
          next.push({ id: call.to, depth: depth + 1, chain: [...chain, call.to] });
        }
      }
    }
    frontier = next;
  }
  return sites;
}

function functionNodeAt(sourceFile, symbol) {
  let found = null;
  const visit = node => {
    if (found) return;
    const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    if (end < symbol.startLine || start > symbol.endLine) return;
    if ((ts.isFunctionLike(node) || ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) && start === symbol.startLine && end === symbol.endLine) { found = node; return; }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (found && (ts.isPropertyDeclaration(found) || ts.isVariableDeclaration(found)) && found.initializer && ts.isFunctionLike(found.initializer)) return found.initializer;
  return found;
}

function tsFunction(index, symbol) {
  if (!['typescript', 'javascript'].includes(symbol.language)) return null;
  const content = index.snapshot.contents[symbol.file];
  if (typeof content !== 'string') return null;
  const sourceFile = ts.createSourceFile(symbol.file, content, ts.ScriptTarget.Latest, true, scriptKindFor(symbol.file));
  const node = functionNodeAt(sourceFile, symbol);
  return node ? { sourceFile, node } : null;
}

const lineOf = (sourceFile, node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

/** Shared-state access key: `this.x` / module-level identifiers written inside the function. */
function stateKey(expression, sourceFile) {
  if (ts.isPropertyAccessExpression(expression) && expression.expression.kind === ts.SyntaxKind.ThisKeyword) return `this.${expression.name.text}`;
  if (ts.isElementAccessExpression(expression) && expression.expression.kind === ts.SyntaxKind.ThisKeyword) return `this[${expression.argumentExpression.getText(sourceFile).slice(0, 40)}]`;
  if (ts.isPropertyAccessExpression(expression) && ts.isPropertyAccessExpression(expression.expression) && expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword) return `this.${expression.expression.name.text}`;
  return null;
}

function readAwaitWrite(sourceFile, fnNode) {
  // Linear scan in source order: reads of shared state, then an await, then a write of the same state.
  const events = [];
  const visit = node => {
    if (node !== fnNode && ts.isFunctionLike(node)) return;
    if (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier)) events.push({ type: 'await', line: lineOf(sourceFile, node), pos: node.getStart(sourceFile) });
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const key = stateKey(node.left, sourceFile);
      if (key) events.push({ type: 'write', key, line: lineOf(sourceFile, node), pos: node.getEnd() });
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) {
      const key = stateKey(node.operand, sourceFile);
      if (key) events.push({ type: 'write', key, line: lineOf(sourceFile, node), pos: node.getEnd() });
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ['set', 'push', 'add', 'delete', 'splice', 'clear'].includes(node.expression.name.text)) {
      const key = stateKey(node.expression.expression, sourceFile) ?? (node.expression.expression.kind === ts.SyntaxKind.ThisKeyword ? null : null);
      if (key) events.push({ type: 'write', key, line: lineOf(sourceFile, node), pos: node.getStart(sourceFile) });
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = stateKey(node, sourceFile);
      if (key && !(node.parent && ts.isBinaryExpression(node.parent) && node.parent.left === node)) events.push({ type: 'read', key, line: lineOf(sourceFile, node), pos: node.getStart(sourceFile) });
    }
    ts.forEachChild(node, visit);
  };
  visit(fnNode);
  events.sort((a, b) => a.pos - b.pos);
  const findings = [];
  for (const write of events.filter(event => event.type === 'write')) {
    const read = events.find(event => event.type === 'read' && event.key === write.key && event.pos < write.pos);
    if (!read) continue;
    const awaitBetween = events.find(event => event.type === 'await' && event.pos > read.pos && event.pos < write.pos);
    if (awaitBetween && !findings.some(item => item.key === write.key)) findings.push({ key: write.key, readLine: read.line, awaitLine: awaitBetween.line, writeLine: write.line });
  }
  return findings;
}

function errorShape(sourceFile, fnNode) {
  const throws = [];
  const catches = [];
  const visit = node => {
    if (node !== fnNode && ts.isFunctionLike(node)) return;
    if (ts.isThrowStatement(node)) throws.push({ line: lineOf(sourceFile, node), text: node.getText(sourceFile).replace(/\s+/g, ' ').slice(0, 140) });
    if (ts.isCatchClause(node)) {
      const statements = node.block.statements;
      const rethrows = statements.some(statement => ts.isThrowStatement(statement)) || /\bthrow\b/.test(node.block.getText(sourceFile));
      // Logging means a call such as console.error(…), logger.warn(…) or log(…); an assignment like `lastError = error` is not logging.
      const isLogCall = statement => ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression) && /^(?:console|log|logger|this\.log(?:ger)?|winston|pino|debug)(?:\.\w+)?$|\.(?:log|warn|error|debug|info|trace)$/i.test(statement.expression.expression.getText(sourceFile));
      const logsOnly = !rethrows && statements.length > 0 && statements.every(isLogCall);
      catches.push({ line: lineOf(sourceFile, node), shape: statements.length === 0 ? 'empty-catch' : rethrows ? 'rethrows' : logsOnly ? 'logs-and-continues' : 'handles-and-continues', text: node.getText(sourceFile).replace(/\s+/g, ' ').slice(0, 160) });
    }
    ts.forEachChild(node, visit);
  };
  visit(fnNode);
  return { throws, catches };
}

const LOOP_KINDS = new Set([ts.SyntaxKind.ForStatement, ts.SyntaxKind.ForOfStatement, ts.SyntaxKind.ForInStatement, ts.SyntaxKind.WhileStatement, ts.SyntaxKind.DoStatement]);

/**
 * Calls that can run more than once per invocation because they sit in the
 * try block of a try statement that is itself inside a loop (the shape of a
 * hand-written retry). Syntactic: it does not establish that the loop repeats.
 */
function callsInRetryShape(sourceFile, fnNode) {
  const found = [];
  const visit = node => {
    if (node !== fnNode && ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node)) {
      let tryStatement = null;
      let loop = null;
      for (let child = node, parent = node.parent; parent && parent !== fnNode; child = parent, parent = parent.parent) {
        if (!tryStatement && ts.isTryStatement(parent) && parent.tryBlock === child) tryStatement = parent;
        if (tryStatement && LOOP_KINDS.has(parent.kind)) { loop = parent; break; }
      }
      if (tryStatement && loop) found.push({ line: lineOf(sourceFile, node), callee: node.expression.getText(sourceFile).slice(0, 80), loopLine: lineOf(sourceFile, loop), tryLine: lineOf(sourceFile, tryStatement), catchLine: tryStatement.catchClause ? lineOf(sourceFile, tryStatement.catchClause) : null });
    }
    ts.forEachChild(node, visit);
  };
  visit(fnNode);
  return found;
}

/**
 * @param {{ index, engine, changeSet? }} env
 * @param {string} concern
 * @param {string[]} symbolIds
 */
export async function investigate(env, concern, symbolIds, { limit = 40 } = {}) {
  if (!CONCERNS.includes(concern)) throw new Error(`concern must be one of ${CONCERNS.join(', ')}`);
  const { index, changeSet } = env;
  const changedById = new Map((changeSet?.symbols ?? []).map(symbol => [symbol.id, symbol]));
  const symbols = symbolIds.map(id => index.symbols.get(id)).filter(Boolean);
  const removed = symbolIds.map(id => changedById.get(id)).filter(symbol => symbol?.status === 'removed');
  if (!symbols.length && !removed.length) throw new Error('No indexed symbol matched; use find_symbols or analyze_change to obtain symbol ids.');
  const evidence = [];
  const openQuestions = [];
  const notDetermined = [];
  const add = item => {
    if (evidence.length >= limit) return;
    if (item.kind !== undefined && !KINDS.has(item.kind)) throw new Error(`evidence item kind ${item.kind} is not an evidence kind`);
    evidence.push({ ...item, kind: item.kind ?? DEFAULT_KIND[item.evidence] ?? EVIDENCE_KIND.PATTERN });
  };
  const contents = index.snapshot.contents;

  if (concern === 'test-coverage') {
    const impact = await env.engine.impact(index, changeSet, symbols.map(symbol => changedById.get(symbol.id) ?? { id: symbol.id }), { maxDepth: 4, limit: 10 });
    for (const symbol of symbols) {
      const direct = (index.callers(symbol.id, { limit: 200, includeNameOnly: false })?.items ?? []).filter(site => index.symbols.get(site.from)?.role === 'test');
      for (const site of direct.slice(0, 8)) add({ claim: `Test code calls ${symbol.qualifiedName} directly`, evidence: EVIDENCE.STATIC, file: site.file, line: site.line, resolution: site.resolution, code: numberedLines(contents[site.file], site.line - 2, site.line + 2) });
      if (!direct.length) add({ claim: `No test calls ${symbol.qualifiedName} directly (resolved calls only)`, evidence: EVIDENCE.STATIC, file: symbol.file, line: symbol.startLine });
    }
    for (const test of impact.tests.items.slice(0, 20)) add({ claim: test.depth <= 1 ? 'Test file reaches the target' : `Test file reaches the target through ${test.depth} call levels`, evidence: EVIDENCE.STATIC, file: test.file, depth: test.depth, resolution: test.resolution, reason: test.reason });
    const changedTests = (changeSet?.files ?? []).filter(file => file.category === 'test');
    if (changeSet) add({ claim: `${changedTests.length} test file(s) changed in this diff`, evidence: EVIDENCE.OBSERVED, files: changedTests.map(file => file.path).slice(0, 20) });
    openQuestions.push('Do the reaching tests assert on the behaviour that changed, or only execute the code path?', 'Which edge cases introduced by the change (new branches, new parameters, error paths) have no test input?');
    notDetermined.push('Whether tests actually execute the target at runtime (no coverage data was collected).', 'Tests that reach the target through dependency injection, HTTP requests, reflection or string-based dispatch.');
  }

  if (concern === 'api-compatibility') {
    for (const symbol of [...symbols, ...removed]) {
      const changed = changedById.get(symbol.id);
      if (changed?.old || changed?.new) add({ claim: `${symbol.qualifiedName}: ${changed.status} (${changed.changes.join(', ')})`, evidence: EVIDENCE.OBSERVED, old: changed.old ? { signature: changed.old.signature, params: changed.old.params, exported: changed.old.exported } : null, new: changed.new ? { signature: changed.new.signature, params: changed.new.params, exported: changed.new.exported } : null, packagePublic: changed.packagePublic });
      if (changed?.status === 'removed') {
        const impact = await env.engine.impact(index, changeSet, [changed], {});
        for (const dangling of impact.danglingReferences) add({ claim: `Reference to removed ${changed.qualifiedName} still present`, evidence: dangling.evidence, file: dangling.file, line: dangling.line, referenceKind: dangling.kind });
        continue;
      }
      const params = index.symbols.get(symbol.id)?.params;
      const callers = index.callers(symbol.id, { limit: 500, includeNameOnly: false });
      let incompatible = 0;
      for (const site of callers?.items ?? []) {
        const call = (index.callsOut.get(site.from) ?? []).map(ref => index.call(ref)).find(item => item.line === site.line && (item.to === symbol.id || item.candidates?.includes(symbol.id)));
        if (!call || !params || call.spread) continue;
        const tooFew = call.argCount < params.min;
        const tooMany = params.max !== null && params.max !== undefined && call.argCount > params.max;
        if (tooFew || tooMany) {
          incompatible++;
          add({ claim: `Call passes ${call.argCount} argument(s); ${symbol.qualifiedName} now takes ${params.min}${params.max === null ? '+' : params.max === params.min ? '' : `–${params.max}`}`, evidence: EVIDENCE.STATIC, file: site.file, line: site.line, changedInThisDiff: (changeSet?.files ?? []).some(file => file.path === site.file), code: numberedLines(contents[site.file], site.line, site.line) });
        }
      }
      const external = (callers?.items ?? []).filter(site => !(changeSet?.files ?? []).some(file => file.path === site.file));
      add({ claim: `${callers?.total ?? 0} resolved/possible call site(s); ${external.length} in files not touched by this change; ${incompatible} with an argument count outside the new parameter range`, evidence: EVIDENCE.STATIC, target: symbol.id });
      const importers = (index.importers.get(symbol.file) ?? []).filter(item => (item.names ?? []).some(name => name.imported === symbol.name || name.imported === '*'));
      if (importers.length) add({ claim: `${importers.length} module(s) import the name ${symbol.name}`, evidence: EVIDENCE.STATIC, files: importers.slice(0, 15).map(item => `${item.file}:${item.line}`) });
    }
    openQuestions.push('Are there consumers outside this repository (published package, HTTP clients, other services) that this analysis cannot see?', 'Did default values, return shape, thrown errors or async-ness change in a way existing callers depend on?');
    notDetermined.push('Type-level compatibility of argument and return types (argument counts are checked; types are not).', 'Consumers outside the snapshot.');
  }

  if (concern === 'field-consumers') {
    if (!changeSet) notDetermined.push('Field changes need a change set: call analyze_change first.');
    else {
      const files = new Set([...symbols, ...removed].map(symbol => symbol.file));
      const analysis = await env.engine.fieldChanges(changeSet);
      let relevant = analysis.fields.filter(field => files.has(field.declaration.base.file) || files.has(field.declaration.head?.file));
      if (!relevant.length && analysis.fields.length) {
        add({ claim: `No field changed in the targets' files; listing the change set's ${analysis.fields.length} field change(s) instead, since the targets may consume them`, evidence: EVIDENCE.OBSERVED });
        relevant = analysis.fields;
      }
      for (const field of relevant) {
        const declared = field.declaration;
        add({ kind: EVIDENCE_KIND.OBSERVATION, claim: field.change === 'renamed' ? `Field ${field.owner}.${field.oldName} is renamed to ${field.newName}` : field.change === 'removed' ? `Field ${field.owner}.${field.oldName} is removed` : `Field ${field.owner}.${field.oldName}: ${field.change}`,
          evidence: EVIDENCE.OBSERVED, file: declared.head?.file ?? declared.base.file, line: declared.head?.line ?? declared.base.line, base: declared.base, head: declared.head, declarationKind: field.declarationKind,
          ...(field.renameEvidence ? { renameEvidence: field.renameEvidence } : {}), referencesChangedInThisDiff: field.referencesChangedInThisDiff });
        if (field.baseReferences) add({ kind: EVIDENCE_KIND.RELATION, claim: `On base, the checker resolved ${field.baseReferences.resolvedToField} reference(s) to ${field.owner}.${field.oldName}; ${field.baseReferences.nameOnly} more matched by name only`, evidence: EVIDENCE.STATIC, sample: field.baseReferences.sample, scope: field.baseReferences.scope });
        for (const ref of field.headReferences.items) {
          const strong = ref.baseResolution || ref.match.kind === 'type-lacks-property';
          add({ kind: ref.match.kind === 'name-only' ? EVIDENCE_KIND.PATTERN : EVIDENCE_KIND.RELATION,
            claim: `${ref.fileStatus === 'unchanged' ? 'Unchanged' : 'Changed'} file still references .${field.oldName}${ref.baseResolution ? ' (resolved to this field on base)' : ''}: ${ref.match.note ?? ref.match.kind}`,
            evidence: ref.match.evidence, file: ref.file, line: ref.line, access: ref.access, from: ref.from, match: ref.match.kind, code: ref.code, ...(strong ? {} : { caution: 'name-only: may refer to another object with a field of this name' }) });
        }
        if (field.headReferences.notListed) notDetermined.push(`${field.headReferences.notListed} more reference(s) to .${field.oldName} are not listed.`);
        for (const other of field.sameNameOtherDeclarations?.items ?? []) add({ kind: EVIDENCE_KIND.RELATION, claim: `.${field.oldName} here resolves to a different declaration; not a consumer of ${field.owner}.${field.oldName}`, evidence: EVIDENCE.STATIC, file: other.file, line: other.line, resolvesTo: other.resolvesTo });
        for (const impl of field.implementations ?? []) add({ kind: EVIDENCE_KIND.RELATION, claim: `${impl.symbol} ${impl.relation} ${field.owner}${impl.declaresOldName ? ` and still declares ${field.oldName}` : ''}${impl.declaresNewName === null ? ` and does not declare ${field.newName}` : ''}`, evidence: EVIDENCE.STATIC, file: impl.file, line: impl.declaresOldName?.line ?? impl.line, fileStatus: impl.fileStatus });
        const unchangedRefs = field.headReferences.items.filter(ref => ref.fileStatus === 'unchanged');
        if ((field.change === 'renamed' || field.change === 'removed') && unchangedRefs.length) {
          add({ kind: EVIDENCE_KIND.RISK, claim: `${unchangedRefs.length} reference(s) in unchanged files may still expect ${field.owner}.${field.oldName}; if they read it from the changed shape, they now see undefined (or fail to compile)`, evidence: unchangedRefs.some(ref => ref.baseResolution || ref.match.kind === 'type-lacks-property') ? EVIDENCE.STATIC : EVIDENCE.HEURISTIC,
            file: unchangedRefs[0].file, line: unchangedRefs[0].line, basedOn: ['the remaining references listed above'],
            assumes: ['The referenced object comes from the changed declaration (established by the checker only where match is type-lacks-property or baseResolution is present).'],
            wouldRefute: ['The receiver is a different type that still has this field.', 'A compatibility alias (getter, mapping) for the old name.'] });
        }
        notDetermined.push(...field.unknowns);
      }
      if (!relevant.length) add({ claim: 'No field added, removed, renamed or retyped in this change set', evidence: EVIDENCE.OBSERVED });
      notDetermined.push(...analysis.notes, 'Consumers outside the snapshot (other services, serialized payloads, databases) that use the field name.');
      openQuestions.push('Is the old field name part of a serialized format (JSON, database column, event payload) read by code outside this repository?', 'Should the old name be kept as a deprecated alias during a migration?');
    }
  }

  if (concern === 'async-behaviour') {
    if (!changeSet) notDetermined.push('Async behaviour changes need a change set: call analyze_change first.');
    else {
      const ids = new Set(symbols.map(symbol => symbol.id));
      const analysis = env.engine.asyncChanges(changeSet);
      const relevant = analysis.results.filter(item => ids.has(item.symbol.id));
      for (const item of relevant) {
        add({ kind: EVIDENCE_KIND.OBSERVATION, claim: `${item.symbol.qualifiedName}: ${item.kind} (${item.classification})`, evidence: EVIDENCE.OBSERVED, file: item.symbol.file, line: item.head?.line,
          oldBehaviour: item.oldBehaviour, newBehaviour: item.newBehaviour, base: item.base, head: item.head, ...(item.nestedFunctionLine ? { nestedFunctionLine: item.nestedFunctionLine } : {}),
          callers: { total: item.callers.total, unchanged: item.callers.unchanged, items: item.callers.items }, tests: item.tests });
        if (item.classification !== 'likely-equivalent') add({ kind: EVIDENCE_KIND.RISK, claim: `Callers of ${item.symbol.qualifiedName} may observe different behaviour: ${item.newBehaviour}`, evidence: EVIDENCE.HEURISTIC, file: item.symbol.file, line: item.head?.line, basedOn: [`the ${item.kind} observation`], assumes: item.assumptions, wouldRefute: ['The change is intended and callers already handle the new behaviour.', ...item.unknowns.map(text => `Answer to: ${text}`)] });
      }
      if (!relevant.length) add({ claim: `No async behaviour change found in the targets (${analysis.results.length} elsewhere in the change set)`, evidence: EVIDENCE.OBSERVED });
      notDetermined.push(...analysis.notes);
      openQuestions.push('Is each behaviour change intended (an intentional Promise return can be correct)?', 'Do the callers listed handle rejections and Promise-valued results the way the new code produces them?');
    }
  }

  if (concern === 'semantic-resolution') {
    const targetIds = [...symbols].filter(symbol => ['python', 'rust'].includes(symbol.language)).map(symbol => symbol.id);
    if (!targetIds.length) notDetermined.push('semantic-resolution applies to Python and Rust symbols; TypeScript/JavaScript relationships already come from the TypeScript checker.');
    else {
      const report = await env.engine.semanticEvidence({ changeSet, symbolIds: targetIds });
      for (const result of report.results) {
        if (result.unavailable) {
          add({ claim: `No ${result.language} language server answers: ${result.unavailable}`, evidence: EVIDENCE.OBSERVED, status: report.status.servers[result.language] });
          notDetermined.push(...result.unknowns);
          continue;
        }
        add({ kind: EVIDENCE_KIND.OBSERVATION, claim: `${result.provenance.server}: ${result.limits.queries} quer(ies) sent, cache ${result.cache.status}; outcomes ${Object.entries(result.counts).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`, evidence: EVIDENCE.OBSERVED, provenance: result.provenance, environment: result.environment, ...(result.cache.note ? { cache: result.cache } : {}) });
        for (const item of result.calls.filter(call => ['conflict', 'gain', 'ours-only', 'server-external'].includes(call.outcome)).slice(0, 25)) {
          add({ kind: EVIDENCE_KIND.RELATION, claim: item.outcome === 'conflict' ? `Conflict at ${item.call}: ${item.note}` : item.outcome === 'gain' ? `${item.server} resolves ${item.call} to ${item.serverAnswer.qualifiedName}; CausalLoom: ${item.ours.resolution}` : item.outcome === 'ours-only' ? `${item.server} returned no definition for ${item.call}; CausalLoom: ${item.ours.qualifiedName} (${item.ours.method})` : `${item.server} resolves ${item.call} outside the snapshot (${item.serverAnswer.location.file})`,
            evidence: item.outcome === 'ours-only' ? item.ours.evidence : EVIDENCE.STATIC, file: item.file, line: item.line, outcome: item.outcome, ours: item.ours, server: item.serverAnswer ?? null, request: item.request });
        }
        const agreed = result.calls.filter(call => call.outcome === 'agree').length;
        if (agreed) add({ kind: EVIDENCE_KIND.RELATION, claim: `${agreed} call edge(s) where ${result.provenance.server} names the same target as CausalLoom`, evidence: EVIDENCE.STATIC });
        for (const ref of result.references) {
          if (ref.error || ref.outcome) { notDetermined.push(`References to ${ref.target.qualifiedName}: ${ref.error ?? ref.outcome}`); continue; }
          add({ kind: EVIDENCE_KIND.RELATION, claim: `${ref.server} lists ${ref.total} reference(s) to ${ref.target.qualifiedName}: ${ref.confirmed} also found by CausalLoom, ${ref.serverOnly.length} only by the server, ${ref.oursOnly.length} CausalLoom call edge(s) not in the server's list`, evidence: EVIDENCE.STATIC, file: ref.target.file, line: ref.target.line, serverOnly: ref.serverOnly.slice(0, 10), oursOnly: ref.oursOnly.slice(0, 10), note: ref.note });
        }
        for (const diagnostic of result.diagnostics.filter(item => item.onChangedLine).slice(0, 15)) add({ kind: EVIDENCE_KIND.RELATION, claim: `${diagnostic.source} ${diagnostic.severity}${diagnostic.code ? ` [${diagnostic.code}]` : ''} on a changed line: ${diagnostic.message}`, evidence: EVIDENCE.STATIC, file: diagnostic.file, line: diagnostic.line });
        const offChanged = result.diagnostics.filter(item => !item.onChangedLine).length;
        if (offChanged) notDetermined.push(`${offChanged} diagnostic(s) on unchanged lines of the opened files are not listed.`);
        if (result.environment?.issues?.length) notDetermined.push(...result.environment.issues);
        notDetermined.push(...result.unknowns);
      }
    }
    openQuestions.push('Where the server and CausalLoom disagree, which target does the code actually reach at runtime?');
  }

  if (concern === 'error-handling') {
    for (const symbol of symbols) {
      const parsed = tsFunction(index, symbol);
      if (parsed) {
        const shape = errorShape(parsed.sourceFile, parsed.node);
        for (const item of shape.throws.slice(0, 10)) add({ claim: `${symbol.qualifiedName} throws`, evidence: EVIDENCE.OBSERVED, file: symbol.file, line: item.line, text: item.text });
        for (const item of shape.catches.slice(0, 10)) add({ claim: `catch clause: ${item.shape}`, evidence: EVIDENCE.OBSERVED, file: symbol.file, line: item.line, text: item.text });
      } else notDetermined.push(`Throw/catch structure of ${symbol.qualifiedName} (${symbol.language}) is not analyzed by this concern.`);
      // Outgoing calls into async project functions whose promise is not handled.
      for (const call of index.callees(symbol.id, { limit: 400 }).items) {
        const callee = call.to ? index.symbols.get(call.to) : null;
        if (returnsPromise(callee) && call.consumption === 'statement') add({ claim: `Promise from ${callee.qualifiedName} is neither awaited, returned nor chained`, evidence: EVIDENCE.STATIC, file: call.file, line: call.line, code: numberedLines(contents[call.file], call.line, call.line) });
      }
      // How callers treat this symbol's failures.
      const callers = index.callers(symbol.id, { limit: 100, includeNameOnly: false })?.items ?? [];
      const summary = {};
      for (const site of callers) {
        const call = (index.callsOut.get(site.from) ?? []).map(ref => index.call(ref)).find(item => item.line === site.line && (item.to === symbol.id || item.candidates?.includes(symbol.id)));
        if (!call) continue;
        const key = `${call.consumption}/${call.tryContext}`;
        summary[key] = (summary[key] ?? 0) + 1;
        if (returnsPromise(symbol) && call.consumption === 'statement') add({ claim: `Caller does not await or return the promise of ${symbol.qualifiedName}`, evidence: EVIDENCE.STATIC, file: site.file, line: site.line, code: numberedLines(contents[site.file], site.line, site.line) });
      }
      if (callers.length) add({ claim: `Caller handling of ${symbol.qualifiedName} (consumption/try-context → count)`, evidence: EVIDENCE.STATIC, distribution: summary });
    }
    openQuestions.push('Which failures can the changed code raise now that it could not before, and does every caller handle them?', 'Are errors swallowed where the caller needs to know (empty or log-only catch)?');
    notDetermined.push('Exceptions thrown by library calls (library types are not loaded).', 'Rejections propagated through callbacks or event emitters.');
  }

  if (concern === 'side-effects' || concern === 'idempotency') {
    const sites = effectSitesReachable(index, symbols.map(symbol => symbol.id), { maxDepth: 3, limit: 30 });
    for (const site of sites) add({ claim: `${site.effect} call reachable from target`, ...site, code: numberedLines(contents[site.file], site.line, site.line) });
    if (!sites.length) add({ claim: 'No effect-like call site recognized within 3 resolved call levels', evidence: EVIDENCE.HEURISTIC });
    if (concern === 'idempotency') {
      const scanned = new Set();
      const scan = (symbol, why) => {
        if (!symbol || scanned.has(symbol.id)) return;
        scanned.add(symbol.id);
        const lines = (contents[symbol.file] ?? '').split('\n').slice(symbol.startLine - 1, symbol.endLine);
        lines.forEach((text, offset) => {
          if (TRANSACTION_RE.test(text)) add({ claim: 'Transaction boundary marker', evidence: EVIDENCE.HEURISTIC, file: symbol.file, line: symbol.startLine + offset, text: text.trim().slice(0, 160), where: why });
          if (IDEMPOTENCY_RE.test(text)) add({ claim: 'Idempotency/uniqueness marker', evidence: EVIDENCE.HEURISTIC, file: symbol.file, line: symbol.startLine + offset, text: text.trim().slice(0, 160), where: why });
        });
      };
      for (const symbol of symbols) scan(symbol, 'target');
      // Effects reached from a call in a retry-shaped loop inside the target can happen more than once per invocation.
      const retryRisks = [];
      for (const symbol of symbols) {
        const parsed = tsFunction(index, symbol);
        if (!parsed) { if (!['typescript', 'javascript'].includes(symbol.language)) notDetermined.push(`Retry-loop shapes in ${symbol.qualifiedName} (${symbol.language}) are not analyzed.`); continue; }
        const repeated = callsInRetryShape(parsed.sourceFile, parsed.node);
        if (!repeated.length) continue;
        const callsByLine = new Map();
        for (const ref of index.callsOut.get(symbol.id) ?? []) { const call = index.call(ref); if (!callsByLine.has(call.line)) callsByLine.set(call.line, []); callsByLine.get(call.line).push(call); }
        for (const item of repeated) {
          const calls = callsByLine.get(item.line) ?? [];
          const direct = calls.map(call => classifyEffect(call)).find(Boolean);
          const reached = calls.filter(call => call.to).flatMap(call => effectSitesReachable(index, [call.to], { maxDepth: 2, limit: 5 }));
          if (!direct && !reached.length) continue;
          const where = { file: symbol.file, line: item.line };
          add({ kind: EVIDENCE_KIND.OBSERVATION, claim: `${item.callee}(…) on line ${item.line} is inside a try block (catch on line ${item.catchLine}) within a loop that starts on line ${item.loopLine}`,
            evidence: EVIDENCE.OBSERVED, ...where, loopLine: item.loopLine, catchLine: item.catchLine, basis: 'syntax tree',
            code: numberedLines(contents[symbol.file], item.loopLine, Math.min(item.loopLine + 12, symbol.endLine)) });
          add({ kind: EVIDENCE_KIND.PATTERN, claim: direct ? `${item.callee} is classified as a ${direct} call by its name` : `${item.callee} reaches ${reached.map(site => `${site.effect} call ${site.call} (${site.file}:${site.line})`).slice(0, 3).join(', ')}`,
            evidence: EVIDENCE.HEURISTIC, ...where, basis: direct ? 'method/receiver name pattern' : 'resolved call chain (static) to a call classified by name pattern (heuristic)',
            reached: reached.slice(0, 3).map(site => ({ effect: site.effect, call: site.call, file: site.file, line: site.line, resolution: site.resolution })) });
          retryRisks.push({ symbol, item, where });
        }
      }
      // Risks are stated after the scan for markers, so the assumption can say whether one was seen.
      for (const { symbol, item, where } of retryRisks) {
        const markerSeen = evidence.some(entry => entry.claim === 'Idempotency/uniqueness marker');
        add({ kind: EVIDENCE_KIND.RISK, claim: `${item.callee}(…) can run more than once per call of ${symbol.qualifiedName}; if its effect is not idempotent, a retry after an attempt that failed after the effect took place repeats the effect`,
          evidence: EVIDENCE.HEURISTIC, ...where, basedOn: ['the try-in-loop observation', 'the effect classification'],
          assumes: ['An attempt can fail after its effect took place (for example a timeout after the remote side processed the request).',
            markerSeen ? 'The idempotency/uniqueness marker listed here does not cover this effect (not checked).' : 'Nothing downstream de-duplicates the repeated effect. No idempotency/uniqueness marker was found in the scanned code, which is not proof that none exists.'],
          wouldRefute: ['An idempotency key or uniqueness constraint that covers this effect.', 'The loop exits on errors that can follow a completed effect.'] });
      }
      for (const site of sites) scan(index.enclosingSymbol(site.file, site.line), 'effect site');
      const { nodes } = index.transitiveCallers(symbols.map(symbol => symbol.id), { maxDepth: 3, maxNodes: 200 });
      for (const [id, info] of nodes) {
        const caller = index.symbols.get(id);
        if (!caller || info.depth === 0) continue;
        if (RETRY_RE.test(caller.qualifiedName) || RETRY_RE.test((contents[caller.file] ?? '').split('\n').slice(caller.startLine - 1, caller.endLine).join('\n'))) {
          add({ claim: 'Caller mentions retry/redelivery semantics', evidence: EVIDENCE.HEURISTIC, file: caller.file, line: caller.startLine, caller: caller.qualifiedName, depth: info.depth, resolution: info.resolution });
        }
      }
      openQuestions.push('If this code runs twice for the same input (retry, redelivery, double submit), which effect happens twice?', 'Is the uniqueness guarantee enforced by the database (constraint) or only by a read-then-write check?', 'Do all effects happen inside one transaction, or can a failure between them leave partial state?');
      notDetermined.push('Database constraints defined outside the indexed source (migrations in other formats, managed schemas).', 'Retry behaviour of infrastructure (queues, HTTP clients, schedulers) configured outside code.');
    } else {
      openQuestions.push('Which effects are new or moved by this change, and are they reverted on failure?');
      notDetermined.push('Effects in library code and in calls that could not be resolved.');
    }
  }

  if (concern === 'concurrency') {
    for (const symbol of symbols) {
      const parsed = tsFunction(index, symbol);
      if (!parsed) { notDetermined.push(`Shared-state analysis of ${symbol.qualifiedName} (${symbol.language}) is not supported.`); continue; }
      for (const item of readAwaitWrite(parsed.sourceFile, parsed.node)) {
        const where = { file: symbol.file, line: item.readLine };
        add({ kind: EVIDENCE_KIND.OBSERVATION, claim: `Read of ${item.key} (line ${item.readLine}) is separated from its write (line ${item.writeLine}) by an await (line ${item.awaitLine})`, evidence: EVIDENCE.OBSERVED, ...where,
          lines: { read: item.readLine, await: item.awaitLine, write: item.writeLine }, basis: 'syntax tree', code: numberedLines(contents[symbol.file], item.readLine, item.writeLine).split('\n').slice(0, 25).join('\n') });
        add({ kind: EVIDENCE_KIND.RISK, claim: `Possible lost update of ${item.key}: if two calls of ${symbol.qualifiedName} interleave at the await on line ${item.awaitLine}, one write can overwrite the other`, evidence: EVIDENCE.HEURISTIC, ...where,
          basedOn: ['the read/await/write observation'],
          assumes: [`${symbol.qualifiedName} can be invoked concurrently on the same object (not established by static analysis).`, `${item.key} is shared between those invocations.`],
          wouldRefute: ['A lock, queue or single-flight around the calls.', 'Callers that serialize invocations.'] });
      }
    }
    const impact = await env.engine.impact(index, changeSet, symbols.map(symbol => changedById.get(symbol.id) ?? { id: symbol.id }), { maxDepth: 4, limit: 5 });
    for (const entry of impact.entryPoints.items.slice(0, 10)) add({ kind: EVIDENCE_KIND.RELATION, claim: 'Entry point from which the target is reachable; whether it can run concurrently depends on how it is invoked', evidence: entry.evidence, file: entry.file, line: entry.lines[0], name: entry.qualifiedName, entryKind: entry.kind, detail: entry.detail, depth: entry.depth });
    openQuestions.push('Can two invocations run concurrently for the same entity (parallel requests, multiple workers, re-entrant events)?', 'Is the check-then-act sequence protected by a lock, a transaction with the right isolation level, or a database constraint?');
    notDetermined.push('Locks, isolation levels and single-flight guarantees provided by infrastructure.', 'Shared state reached through module singletons or external stores (only this.x state inside the target is scanned).');
  }

  if (concern === 'data-flow') {
    const analysis = await env.engine.taintAnalysis({ symbolIds: symbols.map(symbol => symbol.id) });
    notDetermined.push(`Analysis scope: ${analysis.scope.files} file(s) (${analysis.scope.basis ?? 'whole snapshot'})${analysis.scope.truncated ? ', truncated at the file limit' : ''}.`);
    const spans = symbols.map(symbol => ({ file: symbol.file, start: symbol.startLine, end: symbol.endLine }));
    const inSpan = item => item && spans.some(span => span.file === item.file && item.startLine >= span.start && item.startLine <= span.end);
    for (const finding of analysis.findings) {
      if (!(inSpan(finding.source) || inSpan(finding.sink) || finding.path.some(step => inSpan(step.evidence)))) continue;
      add({ kind: EVIDENCE_KIND.RISK, claim: finding.title, evidence: EVIDENCE.HEURISTIC, assumes: ['The source is attacker- or user-controlled and the recognized gates are the only checks (pattern-based).'], findingId: finding.id, statusDetail: finding.statusDetail, effect: finding.effect, source: { file: finding.source.file, line: finding.source.startLine, excerpt: finding.source.excerpt }, sink: { file: finding.sink.file, line: finding.sink.startLine, excerpt: finding.sink.excerpt }, steps: finding.path.length, gates: finding.gates.length });
    }
    if (!evidence.length) add({ claim: 'No source-to-effect candidate passes through the targets', evidence: EVIDENCE.HEURISTIC });
    notDetermined.push('Taint sources are recognized for request/event shapes and configured selectors only; other untrusted inputs are not modeled.', 'Data-flow analysis covers TypeScript/JavaScript only.');
  }

  return {
    schema: 'causalloom.investigation.v3', concern, snapshot: index.snapshot.id,
    targets: [...symbols.map(symbol => index.brief(symbol.id)), ...removed.map(symbol => ({ id: symbol.id, qualifiedName: symbol.qualifiedName, status: 'removed', file: symbol.file }))],
    evidence, byKind: countKinds(evidence), kinds: KIND_LEGEND, truncated: evidence.length >= limit, openQuestions, notDetermined,
    verdict: 'none — this is evidence for the reviewer to weigh, not a conclusion'
  };
}
