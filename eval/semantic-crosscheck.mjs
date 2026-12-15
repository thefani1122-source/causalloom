#!/usr/bin/env node
/**
 * Cross-check of CausalLoom's syntactic call resolution against a semantic
 * language server (Pyright for Python, rust-analyzer for Rust).
 *
 * For each call site the Tree-sitter adapter extracted, the language server is
 * asked for the definition of the callee name at that call, and the answer is
 * mapped back to a CausalLoom symbol. The two resolutions are then compared:
 *
 *   agree            both name the same project symbol (a class and its constructor count as the same)
 *   disagree         both name a project symbol, different ones
 *   gain             CausalLoom has no single target (unresolved, possible, ambiguous); the server names one
 *   gainExternal     CausalLoom has no target; the server points outside the snapshot (stdlib, dependency)
 *   oursOnly         CausalLoom resolved; the server returned nothing
 *   oursProjectServerExternal / oursExternalServerProject
 *   bothExternal     both say the target is outside the snapshot
 *   neither          neither resolves it
 *   serverNonSymbol  the server points into the project but not at a symbol CausalLoom records (a variable, a parameter, an import alias)
 *   positionNotFound the callee name could not be located on the call's lines
 *
 * This is a measurement, not a feature: nothing it learns is written into the
 * index, and no CausalLoom relationship is upgraded to compiler-resolved.
 *
 *   node eval/semantic-crosscheck.mjs <repo> --language python|rust [--max-calls 3000] [--samples 8]
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Engine } from '../src/engine.mjs';
import { LspClient } from '../src/languages/lsp-client.mjs';

const SERVERS = {
  python: { command: 'pyright-langserver', args: ['--stdio'], languageId: 'python', settings: { python: { analysis: { autoSearchPaths: true, diagnosticMode: 'openFilesOnly' } } } },
  rust: {
    command: 'rust-analyzer', args: [], languageId: 'rust', settings: {},
    // Build scripts and proc macros are off: no code from the analysed repository is executed.
    initializationOptions: { cargo: { buildScripts: { enable: false } }, procMacro: { enable: false }, checkOnSave: false, cachePriming: { enable: true } },
    capabilities: { experimental: { serverStatusNotification: true } }
  }
};

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 0-based position of the callee name of a call, searched on the call's lines from its start column. */
function calleePosition(lines, call) {
  const member = String(call.member ?? '').replace(/!$/, '');
  if (!member || !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(member)) return null;
  const patterns = [new RegExp(`\\b${escape(member)}\\s*(?:::\\s*<[^()]*>\\s*)?[(!]`, 'u'), new RegExp(`\\b${escape(member)}\\b`, 'u')];
  for (const pattern of patterns) {
    for (let line = call.line - 1; line <= Math.min((call.endLine ?? call.line) - 1, lines.length - 1); line++) {
      const from = line === call.line - 1 ? Math.max(0, call.column - 1) : 0;
      const match = pattern.exec(lines[line].slice(from));
      if (match) return { line, character: from + match.index };
    }
  }
  return null;
}

/** The innermost symbol of `file` named `name` whose span contains `line` (1-based). */
function symbolAt(index, file, line, name) {
  let best = null;
  for (const id of index.fileSymbols.get(file) ?? []) {
    const symbol = index.symbols.get(id);
    if (symbol.kind === 'module' || symbol.name !== name || line < symbol.startLine || line > symbol.endLine) continue;
    if (!best || symbol.endLine - symbol.startLine < best.endLine - best.startLine) best = symbol;
  }
  return best;
}

const sameTarget = (index, a, b) => a === b || index.symbols.get(a)?.container === b || index.symbols.get(b)?.container === a;

export async function crossCheck(repo, { language, maxCalls = 3000, samples = 8, log = () => {} }) {
  const server = SERVERS[language];
  if (!server) throw new Error(`no language server configured for ${language}`);
  const root = path.resolve(repo);
  const engine = new Engine(root, { cacheDir: false });
  const startedIndex = performance.now();
  const index = await engine.refresh();
  const indexMs = Math.round(performance.now() - startedIndex);
  const files = [...index.facts.keys()].filter(file => index.facts.get(file).symbols?.[0]?.language === language).sort();
  const allCalls = files.flatMap(file => index.facts.get(file).calls.map(call => ({ file, call })));
  const stride = Math.max(1, Math.ceil(allCalls.length / maxCalls));
  const chosen = allCalls.filter((_, i) => i % stride === 0);

  let quiescent = language !== 'rust';
  let quiescentResolve;
  const quiescentPromise = new Promise(resolve => { quiescentResolve = resolve; if (quiescent) resolve(); });
  const client = new LspClient(server.command, server.args, {
    cwd: root, settings: server.settings,
    onNotification: (method, params) => { if (method === 'experimental/serverStatus' && params?.quiescent) { quiescent = true; quiescentResolve(); } }
  });
  const started = performance.now();
  const counts = { agree: 0, disagree: 0, gain: 0, gainExternal: 0, oursOnly: 0, oursProjectServerExternal: 0, oursExternalServerProject: 0, bothExternal: 0, neither: 0, serverNonSymbol: 0, positionNotFound: 0, serverError: 0 };
  const examples = Object.fromEntries(Object.keys(counts).map(key => [key, []]));
  const byOurMethod = {};
  let serverVersion = null;
  try {
    const init = await client.initialize(root, { capabilities: server.capabilities, initializationOptions: server.initializationOptions });
    serverVersion = init?.serverInfo ? `${init.serverInfo.name} ${init.serverInfo.version ?? ''}`.trim() : null;
    const contents = new Map();
    for (const file of files) {
      const text = await readFile(path.join(root, file), 'utf8');
      contents.set(file, text.split('\n'));
      client.open(path.join(root, file), server.languageId, text);
    }
    if (!quiescent) {
      let timer;
      try { await Promise.race([quiescentPromise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('rust-analyzer did not finish loading within 600 s')), 600000); })]); }
      finally { clearTimeout(timer); }
    }
    const readyMs = Math.round(performance.now() - started);
    log(`${serverVersion ?? server.command}: ready after ${readyMs} ms; ${chosen.length} of ${allCalls.length} call sites`);
    let done = 0;
    for (const { file, call } of chosen) {
      const position = calleePosition(contents.get(file), call);
      const ours = call.to ? 'project' : call.resolution === 'external' ? 'external' : 'none';
      let outcome;
      let serverTarget = null;
      if (!position) outcome = 'positionNotFound';
      else {
        let definitions;
        try { definitions = await client.definition(path.join(root, file), position.line, position.character, { timeoutMs: 30000 }); }
        catch (error) { outcome = 'serverError'; serverTarget = String(error.message).slice(0, 160); }
        if (!outcome) {
          const inside = definitions.filter(item => item.file?.startsWith(`${root}${path.sep}`));
          if (!definitions.length) outcome = ours === 'project' ? 'oursOnly' : ours === 'external' ? 'neither' : 'neither';
          else if (!inside.length) { serverTarget = definitions[0].file; outcome = ours === 'project' ? 'oursProjectServerExternal' : ours === 'external' ? 'bothExternal' : 'gainExternal'; }
          else {
            const symbols = inside.map(item => {
              const rel = path.relative(root, item.file).split(path.sep).join('/');
              const lineText = (contents.get(rel) ?? [])[item.line] ?? '';
              const name = /^[\p{L}\p{N}_]+/u.exec(lineText.slice(item.character))?.[0];
              return { rel, line: item.line + 1, symbol: name ? symbolAt(index, rel, item.line + 1, name) : null };
            });
            const found = symbols.filter(item => item.symbol);
            serverTarget = found[0] ? `${found[0].symbol.qualifiedName} (${found[0].rel}:${found[0].line})` : `${symbols[0].rel}:${symbols[0].line}`;
            if (!found.length) outcome = 'serverNonSymbol';
            else if (ours === 'project') outcome = found.some(item => sameTarget(index, item.symbol.id, call.to)) ? 'agree' : 'disagree';
            else if (ours === 'external') outcome = 'oursExternalServerProject';
            else outcome = 'gain';
          }
        }
      }
      counts[outcome]++;
      const method = call.method ?? 'unknown';
      byOurMethod[method] ??= {};
      byOurMethod[method][outcome] = (byOurMethod[method][outcome] ?? 0) + 1;
      if (examples[outcome].length < samples) examples[outcome].push({ at: `${file}:${call.line}`, call: call.name, ours: call.to ? index.symbols.get(call.to)?.qualifiedName : call.resolution, ourMethod: method, server: serverTarget });
      if (++done % 500 === 0) log(`  ${done}/${chosen.length}`);
    }
    const queryMs = Math.round(performance.now() - started) - readyMs;
    const oursResolved = counts.agree + counts.disagree + counts.oursOnly + counts.oursProjectServerExternal;
    return {
      schema: 'causalloom.semantic-crosscheck.v1', repo: path.basename(root), language, server: serverVersion ?? server.command, serverOptions: server.initializationOptions ?? server.settings,
      files: files.length, callSites: allCalls.length, checked: chosen.length, sampling: stride === 1 ? 'all' : `every ${stride}th call site`,
      timings: { indexMs, serverReadyMs: readyMs, queryMs },
      counts,
      rates: {
        agreementWhereBothResolve: counts.agree + counts.disagree ? counts.agree / (counts.agree + counts.disagree) : null,
        oursResolvedConfirmedByServer: oursResolved ? counts.agree / oursResolved : null,
        serverResolvesWhereOursDoesNot: counts.gain
      },
      byOurMethod, examples
    };
  } finally {
    await client.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const options = { language: null, maxCalls: 3000, samples: 8 };
  let repo = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--language') options.language = args[++i];
    else if (args[i] === '--max-calls') options.maxCalls = Number(args[++i]);
    else if (args[i] === '--samples') options.samples = Number(args[++i]);
    else repo = args[i];
  }
  if (!repo || !options.language) { console.error('usage: semantic-crosscheck.mjs <repo> --language python|rust [--max-calls n]'); process.exit(2); }
  console.log(JSON.stringify(await crossCheck(repo, { ...options, log: line => process.stderr.write(`${line}\n`) }), null, 2));
}
