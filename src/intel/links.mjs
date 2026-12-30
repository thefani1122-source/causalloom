/**
 * Relationships that no call graph shows, because the two ends meet through a
 * name at run time: an HTTP route and the code that requests it, a table and
 * its queries, an event and its listeners, an environment variable and its
 * documentation. Found by text patterns of common frameworks in any language,
 * so every link is heuristic; a link is reported only when both ends are in
 * the repository.
 *
 * Also here: files that history says change together, and lines the last test
 * run did not execute.
 */
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const VERB = 'get|post|put|patch|delete|head|options|all';
/** A quoted string; no back-reference to the opening quote, because this is embedded in larger patterns. */
const STRING = `(?:[rfubRFUB]{0,2})(["'\`])((?:[^"'\`\\\\\\n]|\\\\.){1,200})["'\`]`;
const CLIENT_RECEIVER = /^(?:this\.|self\.|await )?(?:[\w$]*\.)?_?(?:axios\w*|\$?https?|\w*client|\$?fetch\w*|ky|got|requests?|session|superagent|\$|\$?api|restTemplate|webClient)$/i;
/** Names every program uses; an equal name on both sides says nothing. */
const COMMON_EVENTS = /^(?:click|change|error|data|close|end|message|load|ready|connect|connection|disconnect|open|exit|finish|input|submit|key\w*|mouse\w*|touch\w*|focus|blur|scroll|resize|start|stop|drain|readable|abort|unload|beforeunload|DOMContentLoaded|SIG\w+|uncaughtException|unhandledRejection|listening|request|response|upgrade|timeout|pointer\w*|drag\w*|drop|paste|copy|popstate|storage|online|offline|visibilitychange)$/i;

/** `/api/v1/orders/${id}?x=1` → ['api','v1','orders','*'] */
export function segments(text) {
  let value = text.replace(/^\w+:\/\/[^/]+/, '').replace(/^(?:\$?\{[^}]*\}|%s)+(?=\/)/, '').replace(/\$?\{[^}]*\}|%[sd]/g, '*').replace(/[?#].*$/, '').replace(/^\^|\$$/g, '');
  value = value.replace(/<[^>]*>|\([^)]*\)/g, '*');
  return value.split('/').filter(Boolean).map(part => (/^[:*]|\*/.test(part) || /^\d+$/.test(part) ? '*' : part.toLowerCase()));
}

/** Whether a requested path can be served by a route; the route may be mounted under a prefix. */
export function matches(route, request) {
  if (!route.length || route.length > request.length) return false;
  if (route.length === 1 && request.length !== 1) return false; // one word at the end of a longer path is no evidence
  let fixed = 0;
  const offset = request.length - route.length;
  for (let i = 0; i < route.length; i++) {
    if (route[i] === '*') continue;
    if (route[i] !== request[offset + i]) return false;
    fixed++;
  }
  return fixed > 0;
}

/** Every named end of a link in one file. */
export function endsIn(file, text) {
  const out = [];
  if (text.length > 600_000) return out;
  const extension = path.posix.extname(file).toLowerCase();
  const starts = [0];
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) starts.push(at + 1);
  const lineAt = offset => { let low = 0; let high = starts.length - 1; while (low < high) { const middle = (low + high + 1) >> 1; if (starts[middle] <= offset) low = middle; else high = middle - 1; } return low + 1; };
  const lineText = offset => { const start = text.lastIndexOf('\n', offset - 1) + 1; const end = text.indexOf('\n', offset); return text.slice(start, end < 0 ? undefined : end); };
  const each = (source, flags, visit) => { for (const match of text.matchAll(new RegExp(source, `g${flags}`))) if (!/^\s*(?:\/\/|\*|#(?!\[)|--)/.test(lineText(match.index))) visit(match, lineAt(match.index)); };
  const add = (kind, side, key, line, extra = {}) => out.push({ kind, side, key, line, file, ...extra });

  if (/^\.(?:sql|prisma)$/.test(extension)) {
    each('create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(?:[`"\\[]?\\w+[`"\\]]?\\.)?[`"\\[]?(\\w+)', 'i', (m, line) => add('table', 'def', m[1].toLowerCase(), line));
    each('alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?(?:[`"\\[]?\\w+[`"\\]]?\\.)?[`"\\[]?(\\w+)[`"\\]]?([^;]*)', 'i', (m, line) => {
      add('table', 'def', m[1].toLowerCase(), line);
      for (const gone of m[2].matchAll(/\b(?:drop\s+column|rename\s+column)\s+(?:if\s+exists\s+)?[`"[]?(\w+)/gi)) add('column-gone', 'def', `${m[1].toLowerCase()}.${gone[1].toLowerCase()}`, line);
    });
    each('create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(?:[`"\\[]?\\w+[`"\\]]?\\.)?[`"\\[]?(\\w+)[`"\\]]?\\s*\\(', 'i', m => {
      const from = m.index + m[0].length;
      let depth = 1; let at = from; let part = from;
      const column = end => { const name = /^\s*(?:--[^\n]*\n\s*)*[`"[]?(\w+)[`"\]]?\s+\S/.exec(text.slice(part, end)); if (name && !/^(?:primary|foreign|unique|constraint|key|index|check|exclude|like|fulltext|partition)$/i.test(name[1])) add('column', 'def', `${m[1].toLowerCase()}.${name[1].toLowerCase()}`, lineAt(part + name[0].lastIndexOf(name[1]))); };
      for (; at < text.length && depth; at++) { const c = text[at]; if (c === '(') depth++; else if (c === ')') { if (!--depth) column(at); } else if (c === ',' && depth === 1) { column(at); part = at + 1; } else if (c === "'") { const end = text.indexOf("'", at + 1); if (end > 0) at = end; } else if (c === '-' && text[at + 1] === '-') { const end = text.indexOf('\n', at); at = end < 0 ? text.length : end; } }
    });
    each('alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?(?:[`"\\[]?\\w+[`"\\]]?\\.)?[`"\\[]?(\\w+)[`"\\]]?\\s+add\\s+(?:column\\s+)?(?:if\\s+not\\s+exists\\s+)?(?!constraint|primary|foreign|unique|index|check)[`"\\[]?(\\w+)', 'i', (m, line) => add('column', 'def', `${m[1].toLowerCase()}.${m[2].toLowerCase()}`, line));
    if (extension === '.prisma') each('^model\\s+(\\w+)\\s*\\{([^}]*)\\}', 'm', m => {
      const table = (/@@map\("(\w+)"\)/.exec(m[2])?.[1] ?? m[1]).toLowerCase();
      const first = m.index + m[0].indexOf('{') + 1;
      for (const field of m[2].matchAll(/^[ \t]*(\w+)[ \t]+\w.*$/gm)) { const mapped = /@map\("(\w+)"\)/.exec(field[0])?.[1]; add('column', 'def', `${table}.${(mapped ?? field[1]).toLowerCase()}`, lineAt(first + field.index + field[0].indexOf(field[1])), { field: field[1] }); }
    });
    if (extension === '.prisma') each('^model\\s+(\\w+)\\s*\\{([^}]*)\\}', 'm', (m, line) => add('table', 'def', (/@@map\("(\w+)"\)/.exec(m[2])?.[1] ?? m[1]).toLowerCase(), line, { model: m[1] }));
    return out;
  }
  if (/\.env\.(?:example|sample|template)$/.test(file)) { each('^\\s*#?\\s*(?:export\\s+)?([A-Z][A-Z0-9_]{2,})\\s*=', 'm', (m, line) => add('env', 'def', m[1], line)); return out; }
  if (!/^\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|php|rb|swift|vue|svelte)$/.test(extension)) return out;

  // Routes -----------------------------------------------------------------
  const route = (method, value, line, prefix = '') => { if (/(?:^|\/)\*+\/?$/.test(value)) return; /* a catch-all says nothing about what is behind it */ const parts = segments(`${prefix}/${value}`); add('http', 'def', `/${parts.join('/')}`, line, { method: /^(?:all|route|any|use)$/i.test(method ?? 'all') ? null : method.toUpperCase(), parts, text: `${prefix}/${value}`.replace(/\/{2,}/g, '/') }); };
  const routeLines = new Set();
  const routed = (method, value, line, prefix) => { routeLines.add(line); route(method, value, line, prefix); };
  const prefixes = [];
  each(`@(?:Controller|RequestMapping|Path)\\s*\\(\\s*(?:(?:value|path)\\s*=\\s*)?\\{?\\s*${STRING}`, '', (m, line) => { if (/^\s*@/.test(lineText(m.index)) && /\b(?:class|interface)\b/.test(text.slice(m.index, m.index + 600).split(/\n\s*\n/)[0])) prefixes.push([line, m[2]]); });
  if (extension === '.cs') each('\\[Route\\(\\s*"([^"]+)"', '', (m, line) => prefixes.push([line, m[1].replace(/\[controller\]/i, /class\s+(\w+?)Controller\b/.exec(text.slice(m.index))?.[1] ?? '*')]));
  // Prefixes that hold for a block (`r.Group("/api", func(r) { … })`) or for a variable (`v1 := r.Group("/v1")`).
  const blocks = [];
  each(`\\.(?:Group|Route|group|prefix)\\(\\s*${STRING}\\s*(?:,\\s*func\\b|\\)\\s*->\\s*group\\()[^{\\n]*\\{`, '', m => {
    let depth = 1; let at = m.index + m[0].length;
    for (; at < text.length && depth; at++) { const c = text[at]; if (c === '{') depth++; else if (c === '}') depth--; else if (c === '"' || c === "'") { const end = text.indexOf(c, at + 1); const newline = text.indexOf('\n', at); if (end > 0 && (newline < 0 || end < newline)) at = end; } }
    blocks.push({ from: m.index + m[0].length, to: at, prefix: m[2] });
  });
  const groups = new Map();
  each(`(\\w+)\\s*:?=\\s*(\\w+)\\.(?:Group|MapGroup)\\(\\s*${STRING}`, '', m => groups.set(m[1], `${groups.get(m[2]) ?? ''}/${m[4]}`));
  const groupAt = (offset, receiver) => `${blocks.filter(block => offset >= block.from && offset < block.to).map(block => block.prefix).join('/')}/${groups.get(receiver) ?? ''}`;
  const prefixAt = line => prefixes.filter(item => item[0] < line).at(-1)?.[1] ?? '';
  each(`@RequestMapping\\(([^)]*\\bmethod\\s*=\\s*\\{?\\s*(?:RequestMethod\\.)?(${VERB.toUpperCase()})[^)]*)`, '', (m, line) => { const value = new RegExp(`(?:^|value\\s*=|path\\s*=)\\s*\\{?\\s*${STRING}`).exec(m[1]); routed(m[2], value?.[2] ?? '', line, prefixAt(line)); });
  each(`@(?:Api)?(Get|Post|Put|Patch|Delete|Head|Options|All)(?:Mapping)?\\s*\\(\\s*(?:(?:value|path)\\s*=\\s*)?\\{?\\s*(?:${STRING})?`, '', (m, line) => { if (prefixes.length || m[3]) routed(m[1], m[3] ?? '', line, prefixAt(line)); });
  if (extension === '.cs') { each('\\[Http(Get|Post|Put|Patch|Delete)(?:\\(\\s*"([^"]*)")?', '', (m, line) => routed(m[1], m[2] ?? '', line, m[2]?.startsWith('/') ? '' : prefixAt(line))); each('\\.Map(Get|Post|Put|Patch|Delete)\\(\\s*"([^"]+)"', '', (m, line) => routed(m[1], m[2], line)); }
  each(`@[\\w.]+\\.(${VERB}|route|websocket|api_route)\\(\\s*${STRING}`, '', (m, line) => routed(m[1] === 'route' || m[1] === 'websocket' || m[1] === 'api_route' ? 'all' : m[1], m[3], line));
  each(`(?:Route::|\\$(?:app|router|group|r)->)(${VERB}|any|match)\\(\\s*${STRING}`, '', (m, line) => routed(m[1], m[3], line, groupAt(m.index)));
  each(`#\\[(${VERB})\\(\\s*"([^"]+)"`, '', (m, line) => routed(m[1], m[2], line));
  each(`\\.route\\(\\s*"(/[^"]*)"\\s*,\\s*(?:\\w+::)*(${VERB})?`, '', (m, line) => { if (extension === '.rs') routed(m[2], m[1], line); });
  each('\\bHandle(?:Func)?\\(\\s*"(?:([A-Z]+)\\s+)?(/[^"]*)"', '', (m, line) => routed(m[1], m[2], line));
  if (/(?:^|\/)urls\.py$/.test(file)) each(`\\b(?:re_)?path\\(\\s*${STRING}`, '', (m, line) => routed('all', m[2], line));
  if (/(?:^|\/)routes(?:\.rb$|\/)/.test(file) && extension === '.rb') each(`^\\s*(${VERB})\\s*\\(?\\s*${STRING}`, 'm', (m, line) => routed(m[1], m[3], line));
  each(`([\\w$.\\])]+)\\.(${VERB}|GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\\(\\s*${STRING.replace('{1,200}', '{0,200}')}\\s*(,\\s*(?:async\\b|function\\b|\\(|\\[|[A-Za-z_]))?`, '', (m, line) => {
    if (routeLines.has(line) || !m[5]) return;
    const receiver = m[1].split('.').at(-1);
    if (!m[4].startsWith('/') && !groups.has(receiver)) return;
    const server = /^(?:app|server|router|routes?|r|mux|e|g|group|fastify|blueprint|bp|\w*[rR]outer|\w*(?:App|Server|Routes|Group))$/.test(receiver) || (receiver === 'api' && /^,\s*(?:async\b|function\b|\()/.test(m[5]));
    if (server || groups.has(receiver) || blocks.some(block => m.index >= block.from && m.index < block.to)) routed(m[2], m[4], line, groupAt(m.index, receiver));
  });
  const next = /(?:^|\/)app\/((?:.*\/)?)route\.[jt]sx?$/.exec(file) ?? /(?:^|\/)pages\/(api\/.*?)(?:\/index)?\.[jt]sx?$/.exec(file);
  if (next) {
    const value = next[1].replace(/\([^)]*\)\//g, '').replace(/\[+(?:\.\.\.)?(\w+)\]+/g, ':$1');
    let named = false;
    each(`^export\\s+(?:async\\s+)?(?:function|const)\\s+(GET|POST|PUT|PATCH|DELETE)\\b`, 'm', (m, line) => { named = true; route(m[1], value, line); });
    if (!named) route('all', value, 1);
  }
  // `const API_URL = `${HOST}/api/v1`` lets `${API_URL}/orders` be read as the whole path.
  each(`\\b(\\w*(?:URL|Url|BASE|Base|API|Api|HOST|ENDPOINT|PREFIX|prefix)\\w*)\\s*(?::\\s*\\w+\\s*)?=\\s*(?:[^\\n"'\`]{0,60}?)${STRING}`, '', (m, line) => { const parts = segments(m[3]); if (parts.length && parts.length < 5 && !parts.includes('*') && /\//.test(m[3])) add('base', 'def', m[1], line, { parts }); });
  // Requests: any string that looks like a path; it counts only if a route of the project serves it.
  each(STRING, '', (m, line) => {
    const value = m[2];
    if (routeLines.has(line) || !/^(?:\w+:\/\/[^/\s]+|\$?\{[^}]+\}|%s)?\/[\w-]/.test(value) || /\s|\.(?:[cm]?[jt]sx?|css|s[ac]ss|png|svg|jpe?g|html?|json|md|py|go|vue)$/.test(value)) return;
    const before = text.slice(Math.max(0, m.index - 90), m.index);
    if (/\b(?:import|require|from)\s*\(?\s*$/.test(before)) return;
    const concatenated = value.endsWith('/') && /^\s*\+/.test(text.slice(m.index + m[0].length, m.index + m[0].length + 4));
    const call = /([\w$.]+)\s*(?:<[^<>]*>)?\(\s*(?:[rfbu]?)$/i.exec(before)?.[1] ?? '';
    const verb = new RegExp(`(?:^|\\.)(${VERB})(?:Async|FromJsonAsync|AsJsonAsync|ForObject|ForEntity)?$`, 'i').exec(call)?.[1] ?? /method\s*:\s*["'](\w+)["']/.exec(text.slice(m.index, m.index + 200))?.[1] ?? (/^(?:\$?fetch|useSWR|useFetch)$/.test(call) && /^\s*\)/.test(text.slice(m.index + m[0].length)) ? 'get' : undefined);
    const parts = segments(concatenated ? `${value}*` : value);
    if (parts.length) add('http', 'use', `/${parts.join('/')}`, line, { method: verb && !/^all$/i.test(verb) ? verb.toUpperCase() : null, parts, text: value, base: /^\$?\{(?:[\w.]*\.)?(\w+)\}/.exec(value)?.[1], sure: CLIENT_RECEIVER.test(call.split('.').slice(0, -1).join('.') || call) || /^(?:fetch|\$fetch|useFetch|useSWR|axios)$/.test(call) });
  });

  // Where a router is mounted; joined to the routes of its file in linksOf().
  each(`\\binclude_router\\(\\s*([\\w.]+)[^)]*?prefix\\s*=\\s*f?${STRING}`, '', (m, line) => add('mount', 'use', m[1].replace(/\.\w*router$/i, ''), line, { prefix: m[3] }));
  each(`\\.(?:use|register|route|mount|register_blueprint)\\(\\s*${STRING}\\s*,\\s*(?:\\w+\\s*,\\s*)*(\\w+)\\s*[,)]`, '', (m, line) => { if (m[2].startsWith('/')) add('mount', 'use', m[3], line, { prefix: m[2] }); });
  each(`\\b(?:APIRouter|Blueprint)\\([^)]*?(?:url_)?prefix\\s*=\\s*${STRING}`, '', (m, line) => add('mount', 'def', '', line, { prefix: m[2] }));

  // Tables -----------------------------------------------------------------
  each(`(?:__tablename__\\s*=|create_table[\\s(]|createTable\\(|Schema::(?:create|table)\\(|(?:pg|mysql|sqlite)Table\\(|@Entity\\(|\\.ToTable\\(|add_column[\\s(]|rename_column[\\s(]|remove_column[\\s(]|drop_column[\\s(]|@Table\\([^)]*?name\\s*=)\\s*(?:${STRING}|:(\\w+))`, '', (m, line) => add('table', 'def', (m[2] ?? m[3]).toLowerCase(), line));
  each(`\\b(?:remove_column|drop_column|rename_column)[\\s(]+(?:["']|:)(\\w+)["']?\\s*,\\s*(?:["']|:)(\\w+)`, '', (m, line) => add('column-gone', 'def', `${m[1].toLowerCase()}.${m[2].toLowerCase()}`, line));
  each('\\b(?:FROM|JOIN|INTO|UPDATE|from|join|into|update)\\s+(?:[`"\\[]?\\w+[`"\\]]?\\.)?[`"\\[]?([A-Za-z_]\\w{2,})', '', (m, line) => {
    const whole = lineText(m.index);
    // Prose says "from the" too: SQL is written in capitals, or has its verb nearby.
    const statement = /^[A-Z]/.test(m[0]) || /\b(?:select\b[\s\S]*\bfrom|insert\s+into|delete\s+from|update\s+\S+\s+set)\b/i.test(text.slice(Math.max(0, m.index - 160), m.index + 80));
    if (statement && !/^\s*(?:from|import|export)\b|\bfrom\s+["'`.]|\}\s*from\b/.test(whole)) add('table', 'use', m[1].toLowerCase(), line, { sql: true, write: /^(?:into|update)/i.test(m[0]) });
  });
  each(`(?:\\.(?:from|table)|\\bknex|\\bDB::table)\\(\\s*${STRING}`, '', (m, line) => add('table', 'use', m[2].toLowerCase(), line, { sql: true }));
  each('\\b(?:prisma|db|tx|this\\.prisma)\\.(\\w+)\\.(?:find\\w*|create\\w*|update\\w*|upsert|delete\\w*|count|aggregate|groupBy)\\(', '', (m, line) => add('table', 'use', m[1].toLowerCase(), line, { sql: true, model: m[1] }));

  // Columns named in a migration or a model belong to the table named last before them.
  const tables = out.filter(end => end.kind === 'table' && end.side === 'def').sort((a, b) => a.line - b.line);
  if (tables.length) each(`\\b(?:(?:sa\\.|db\\.)?(?:Column|mapped_column)\\(\\s*["'](\\w+)["']|\\$table->\\w+\\(\\s*["'](\\w+)["']|t\\.\\w+\\s+:(\\w+))`, '', (m, line) => { const table = tables.filter(end => end.line <= line).at(-1); if (table) add('column', 'def', `${table.key}.${(m[1] ?? m[2] ?? m[3]).toLowerCase()}`, line); });

  // Events and queues --------------------------------------------------------
  each(`(?:\\.|\\b)(emit|emitAsync|publish|dispatch|broadcast|trigger|sendToQueue|enqueue|produce|sendMessage)\\(\\s*${STRING}`, '', (m, line) => { if (!COMMON_EVENTS.test(m[3]) && m[3].length > 3) add('event', 'use', m[3], line); });
  each(`(?:\\.(?:on|once|addListener|subscribe|consume|listen|process)|@(?:OnEvent|EventPattern|MessagePattern|KafkaListener|RabbitListener|SubscribeMessage|Process))\\(\\s*(?:\\w+\\s*=\\s*)?\\{?\\s*${STRING}`, '', (m, line) => { if (!COMMON_EVENTS.test(m[2]) && m[2].length > 3) add('event', 'def', m[2], line); });

  // The same with a constant for the name: `io.emit(EVENTS.DONE)`. linksOf() looks up its value.
  const constant = '((?:[A-Za-z_$][\\w$]*(?:\\.|::))*[A-Za-z_$][\\w$]*)\\s*[,)]';
  const isConstant = name => /^[A-Z][A-Z0-9_]{2,}$/.test(name.split(/\.|::/).at(-1)) || /^[A-Z]\w+(?:\.|::)\w+$/.test(name);
  each(`(?:\\.|\\b)(?:emit|emitAsync|publish|dispatch|broadcast|trigger|sendToQueue|enqueue|produce|sendMessage)\\(\\s*${constant}`, '', (m, line) => { if (isConstant(m[1])) add('event', 'use', null, line, { ref: m[1] }); });
  each(`(?:\\.(?:on|once|off|addListener|subscribe|consume|listen|process)|@(?:OnEvent|EventPattern|MessagePattern|KafkaListener|RabbitListener|SubscribeMessage|Process))\\(\\s*(?:\\w+\\s*=\\s*)?${constant}`, '', (m, line) => { if (isConstant(m[1])) add('event', 'def', null, line, { ref: m[1] }); });

  // Environment --------------------------------------------------------------
  each(`(?:process\\.env\\.|import\\.meta\\.env\\.)([A-Z][A-Z0-9_]{2,})`, '', (m, line) => add('env', 'use', m[1], line));
  each(`(?:process\\.env\\[|os\\.environ(?:\\.get)?[\\[(]|os\\.getenv\\(|os\\.(?:Getenv|LookupEnv)\\(|System\\.getenv\\(|ENV(?:\\.fetch\\(|\\[)|\\benv(?:::var)?\\(|GetEnvironmentVariable\\()\\s*["']([A-Z][A-Z0-9_]{2,})["']`, '', (m, line) => add('env', 'use', m[1], line));
  each('\\{([^{}]*)\\}\\s*=\\s*(?:process|import\\.meta)\\.env\\b(?!\\s*[.\\[])', '', m => { for (const name of m[1].matchAll(/(?:^|,)\s*([A-Z][A-Z0-9_]{2,})\b/g)) add('env', 'use', name[1], lineAt(m.index + 1 + name.index + name[0].indexOf(name[1]))); });
  return out;
}

/** Values of the constants that event names are written with; a name with several values is left out unless its own file decides. */
function resolveConstants(ends, contents) {
  const wanted = new Map();
  for (const end of ends) if (end.ref) { const name = end.ref.split(/\.|::/).at(-1); if (!wanted.has(name)) wanted.set(name, []); }
  if (!wanted.size) return;
  const any = new RegExp(`(?<![\\w$.])(${[...wanted.keys()].map(name => name.replace(/\$/g, '\\$')).join('|')})\\b\\s*(?::\\s*[\\w.<>&' |]+?)?\\s*(?::|=)\\s*["'\`]([^"'\`\\n]{1,120})["'\`]`, 'g');
  for (const [file, text] of contents) if (/["'`]/.test(text)) for (const match of text.matchAll(any)) wanted.get(match[1])?.push({ file, value: match[2] });
  for (const end of ends) {
    if (!end.ref) continue;
    const path = end.ref.split(/\.|::/);
    let found = wanted.get(path.at(-1));
    const own = found.filter(item => item.file === end.file);
    if (own.length) found = own;
    else if (path.length > 1) { const named = found.filter(item => new RegExp(`\\b${path.at(-2)}\\b`).test(contents.get(item.file) ?? '')); if (named.length) found = named; }
    const values = new Set(found.map(item => item.value));
    if (values.size === 1 && !COMMON_EVENTS.test([...values][0])) end.key = [...values][0];
  }
}

const cache = new WeakMap();
export const forgetLinks = index => cache.delete(index);
/**
 * All links of an index: `partners(end)` gives the other ends of one. Computed once, on first use.
 */
export function linksOf(index) {
  if (cache.has(index)) return cache.get(index);
  const byFile = new Map();
  const tests = new Map();
  for (const [file, text] of Object.entries(index.snapshot.contents)) {
    const role = index.snapshot.entries.get(file)?.primary;
    if (['vendored', 'generated', 'build-output', 'docs'].includes(role)) continue;
    const ends = endsIn(file, text);
    if (ends.length) (role === 'test' ? tests : byFile).set(file, ends);
  }
  const contents = new Map(Object.entries(index.snapshot.contents));
  // Other checkouts the user named (a frontend beside its backend): only their named ends are read.
  for (const { label, snapshot } of index.linked ?? []) for (const [file, text] of Object.entries(snapshot.contents)) {
    if (['test', 'vendored', 'generated', 'build-output', 'docs'].includes(snapshot.entries.get(file)?.primary)) continue;
    const ends = endsIn(file, text).map(end => ({ ...end, file: `${label}/${file}` }));
    if (ends.length) byFile.set(`${label}/${file}`, ends);
    contents.set(`${label}/${file}`, text);
  }
  resolveConstants([...byFile.values(), ...tests.values()].flat(), contents);
  // Routes of a file get the prefix their router is mounted under.
  const prefixes = new Map();
  const files = [...byFile.keys()];
  for (const [file, ends] of byFile) for (const end of ends) {
    if (end.kind !== 'mount') continue;
    if (end.side === 'def') { prefixes.set(file, [end.prefix, ...(prefixes.get(file) ?? [])]); continue; }
    const name = end.key.split('.').at(-1);
    const imported = (index.importsOut.get(file) ?? []).find(item => item.resolvedFile && item.names?.some(entry => entry.local === name || entry.local === end.key));
    const stem = files.filter(other => new RegExp(`(?:^|/)${name}\\.py$`).test(other) && byFile.get(other).some(item => item.kind === 'http' && item.side === 'def'));
    const target = imported && !/\.py$/.test(imported.resolvedFile) ? imported.resolvedFile : stem.length === 1 ? stem[0] : stem.find(other => other.split('/')[0] === file.split('/')[0]);
    if (target && target !== file) prefixes.set(target, [...(prefixes.get(target) ?? []), end.prefix].slice(0, 2));
  }
  for (const [file, list] of prefixes) for (const end of byFile.get(file) ?? []) if (end.kind === 'http' && end.side === 'def') { end.text = `/${[...list].reverse().join('/')}/${end.text}`.replace(/\/{2,}/g, '/'); end.parts = segments(end.text); end.key = `/${end.parts.join('/')}`; }
  const bases = new Map();
  for (const ends of byFile.values()) for (const end of ends) if (end.kind === 'base') { const old = bases.get(end.key); bases.set(end.key, !old || old.join('/') === end.parts.join('/') ? end.parts : []); }
  for (const ends of byFile.values()) for (const end of ends) if (end.base && bases.get(end.base)?.length) { end.parts = [...bases.get(end.base), ...end.parts]; end.key = `/${end.parts.join('/')}`; }
  const links = new Links(byFile, [...tests.values()].flat(), contents);
  cache.set(index, links);
  return links;
}

export class Links {
  constructor(byFile, tests = [], contents = new Map()) {
    this.byFile = byFile;
    this.tests = tests;
    this.contents = contents;
    this.index = new Map();
    this.routes = { def: [], use: [] };
    const models = new Map();
    for (const ends of byFile.values()) for (const end of ends) if (end.side === 'def' && end.model) models.set(end.model.toLowerCase(), end.key);
    for (const ends of byFile.values()) for (const end of ends) {
      if (end.kind === 'http') { this.routes[end.side].push(end); continue; }
      if (end.kind === 'table' && end.model && end.side === 'use') end.key = models.get(end.key) ?? end.key;
      if (!end.key) continue;
      const key = `${end.kind}\0${end.key}`;
      if (!this.index.has(key)) this.index.set(key, { def: [], use: [] });
      this.index.get(key)[end.side].push(end);
    }
  }

  ends(file) { return this.byFile.get(file) ?? []; }
  named(kind, key) { return this.index.get(`${kind}\0${key}`) ?? { def: [], use: [] }; }

  /** Tests that request a route or send an event, without calling the code by name. */
  testsOf(end) {
    if (end.kind === 'http' && end.side === 'def') return this.tests.filter(use => use.kind === 'http' && use.side === 'use' && (!end.method || !use.method || end.method === use.method) && matches(end.parts, use.parts) && this.#best(use).some(route => route.key === end.key));
    if (end.kind === 'event' && end.key) return this.tests.filter(use => use.kind === 'event' && use.key === end.key);
    return [];
  }

  /** Lines of code that name a column, those in files that use its table first. */
  readersOf(table, column) {
    const camel = column.replace(/_(\w)/g, (_, letter) => letter.toUpperCase());
    const word = new RegExp(`(?<![\\w$])(?:${column}|${camel})(?![\\w$])`, 'i');
    const near = new Set([...this.named('table', table).use, ...this.named('table', table).def].map(end => end.file));
    const out = [];
    for (const [file, text] of this.contents) {
      if (/\.(?:sql|prisma|json|toml|md)$|(?:^|\/)(?:migrations?|migrate|alembic)\//i.test(file) || !word.test(text)) continue;
      text.split('\n').forEach((line, i) => { if (word.test(line) && !/^\s*(?:\/\/|\*|#)/.test(line)) out.push({ file, line: i + 1, near: near.has(file), text: line.trim() }); });
    }
    return out.sort((a, b) => Number(b.near) - Number(a.near));
  }

  /** The ends this one connects to; empty when nothing in the repository answers it. */
  partners(end) {
    if (!end.key) return [];
    if (end.kind === 'http') {
      const fits = (route, request) => (!route.method || !request.method || route.method === request.method) && matches(route.parts, request.parts) && (request.sure || route.parts.filter(part => part !== '*').length > 1);
      const found = this.routes[end.side === 'def' ? 'use' : 'def'].filter(other => other.file !== end.file && (end.side === 'def' ? fits(end, other) : fits(other, end)));
      if (end.side === 'def') return found.filter(use => this.#best(use).some(route => route.key === end.key));
      return this.#best(end, found);
    }
    const both = this.named(end.kind, end.key);
    if (end.kind === 'table') { if (!both.def.length) return []; return [...both.def, ...both.use.filter(use => use.sql)].filter(other => other !== end && !(other.file === end.file && other.line === end.line)); }
    if (end.kind === 'env') return end.side === 'def' ? both.use : [];
    if (end.kind === 'event') return both.def.length && both.use.length ? both[end.side === 'def' ? 'use' : 'def'] : [];
    return [];
  }

  /** Of several routes that fit a request, those that spell out most of it. */
  #best(request, candidates = this.routes.def.filter(route => (!route.method || !request.method || route.method === request.method) && matches(route.parts, request.parts))) {
    const weight = route => route.parts.length * 10 + route.parts.filter(part => part !== '*').length;
    const top = Math.max(...candidates.map(weight));
    return candidates.filter(route => weight(route) === top);
  }
}

// ---------------------------------------------------------------------------
// History and test coverage

const git = (root, args, timeout = 8000) => new Promise(resolve => execFile('git', args, { cwd: root, maxBuffer: 64 << 20, timeout, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' } }, (error, stdout) => resolve(error ? '' : stdout)));
const NOT_A_PARTNER = /(?:^|\/)(?:package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.(?:toml|lock)|go\.(?:mod|sum)|CHANGELOG[^/]*|[^/]*\.lock|composer\.json|pyproject\.toml|pom\.xml|build\.gradle(?:\.kts)?)$|\.(?:md|snap|svg|png|txt)$/i;

/** Files that usually change in the same commit. `partners(file)` → [{ file, together, of }]. */
export async function coChanges(root) {
  const text = await git(root, ['log', '--no-merges', '--no-renames', '-n', '800', '--format=%x00', '--name-only']);
  const count = new Map();
  const commitsOf = new Map();
  text.split('\0').forEach((block, commit) => {
    const files = block.split('\n').filter(Boolean);
    if (files.length < 1 || files.length > 20) return; // sweeping commits relate everything to everything
    for (const file of files) { count.set(file, (count.get(file) ?? 0) + 1); if (!commitsOf.has(file)) commitsOf.set(file, []); commitsOf.get(file).push([commit, files]); }
  });
  return { partners(file) {
    const own = commitsOf.get(file) ?? [];
    if (own.length < 4) return [];
    const together = new Map();
    for (const [, files] of own) for (const other of files) if (other !== file && !NOT_A_PARTNER.test(other)) together.set(other, (together.get(other) ?? 0) + 1);
    return [...together].filter(([, times]) => times >= 4 && times >= own.length * 0.5).sort((a, b) => b[1] - a[1]).map(([other, times]) => ({ file: other, together: times, of: own.length }));
  } };
}

const REPORTS = ['coverage/lcov.info', 'lcov.info', 'coverage.xml', 'coverage/cobertura-coverage.xml', 'cover.out', 'coverage.out'];
/** Lines the last test run did not execute, from a report the project's own tools wrote; null without a report. */
export async function lastCoverage(root) {
  for (const name of REPORTS) {
    const info = await stat(path.join(root, name)).catch(() => null);
    if (!info?.isFile() || info.size > 60 << 20) continue;
    return parseCoverage(await readFile(path.join(root, name), 'utf8'), { name, root, at: info.mtimeMs });
  }
  return null;
}
export function parseCoverage(text, { name = '', root = '', at = 0 } = {}) {
  const missed = new Map();
  const seen = new Set();
  const local = file => { const plain = file.replaceAll('\\', '/'); return root && plain.startsWith(`${root}/`) ? plain.slice(root.length + 1) : plain.replace(/^\.\//, ''); };
  const note = (file, line, hits) => { seen.add(file); if (!hits) { if (!missed.has(file)) missed.set(file, new Set()); missed.get(file).add(line); } };
  if (/^mode: /.test(text)) for (const m of text.matchAll(/^(.+):(\d+)\.\d+,(\d+)\.\d+ \d+ (\d+)$/gm)) for (let line = +m[2]; line <= +m[3]; line++) note(m[1], line, +m[4]);
  else if (/^\s*</.test(text)) for (const part of text.split(/<class\b/).slice(1)) { const file = local(/filename="([^"]+)"/.exec(part)?.[1] ?? ''); for (const m of part.matchAll(/<line\b[^>]*\bnumber="(\d+)"[^>]*\bhits="(\d+)"/g)) note(file, +m[1], +m[2]); }
  else { let file = ''; for (const line of text.split('\n')) { if (line.startsWith('SF:')) file = local(line.slice(3).trim()); else if (line.startsWith('DA:')) { const [number, hits] = line.slice(3).split(','); note(file, +number, +hits); } } }
  const find = file => (seen.has(file) ? file : [...seen].find(other => other.endsWith(`/${file}`) || file.endsWith(`/${other}`)));
  return { name, at, missed: file => { const key = find(file); return key ? [...(missed.get(key) ?? [])].sort((a, b) => a - b) : null; } };
}

/**
 * The last commits that touched some lines, newest first, with the first line
 * of what the author wrote about them. By line where the file is unchanged
 * since the last commit, otherwise for the whole file.
 */
export async function historyOf(root, file, from, to, { dirty = false } = {}) {
  const format = '--format=%x00%h%x01%as%x01%s%x01%b';
  const byLine = dirty ? '' : await git(root, ['log', '-n', '4', '--no-patch', format, `-L${from},${to}:${file}`], 1500);
  const text = byLine || await git(root, ['log', '-n', '4', '--no-merges', format, '--', file], 1500);
  return { lines: Boolean(byLine), commits: text.split('\0').filter(Boolean).map(block => {
    const [hash, date, subject, body = ''] = block.split('\x01');
    const why = body.split(/\n\s*\n/).map(part => part.replace(/\s+/g, ' ').trim()).find(part => part.length > 20 && !/^(?:co-authored-by|signed-off-by|reviewed-by|\* |- \[|https?:)/i.test(part)) ?? '';
    return { hash, date, subject, why: why.replace(/^[-*] /, '') };
  }) };
}
