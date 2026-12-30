/** Before an edit: which call sites pass a parameter, and so break or change meaning when it goes. */
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The top-level parts of a parenthesised list that opens at `open`. */
function split(text, open) {
  const parts = [];
  let depth = 0;
  let start = open + 1;
  for (let at = open; at < text.length && at < open + 20_000; at++) {
    const c = text[at];
    if (c === '"' || c === "'" || c === '`') { let end = at + 1; while (end < text.length && text[end] !== c) end += text[end] === '\\' ? 2 : 1; if (c !== "'" || end - at < 200) at = end; continue; }
    if (c === '/' && text[at + 1] === '/') { const end = text.indexOf('\n', at); at = end < 0 ? text.length : end; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (!--depth) { parts.push(text.slice(start, at)); return parts.map(part => part.trim()).filter(Boolean); } }
    else if (c === ',' && depth === 1) { parts.push(text.slice(start, at)); start = at + 1; }
  }
  return null;
}

/** @returns {{ index: number, field: boolean, total: number } | null} */
export function findParameter(signature, name) {
  const open = signature.indexOf('(', Math.max(0, signature.search(/^\s*(?:func\s*\([^)]*\)\s*)/) === 0 ? /^\s*func\s*\([^)]*\)/.exec(signature)[0].length : 0));
  const parts = open < 0 ? null : split(signature, open);
  if (!parts) return null;
  const own = parts.filter((part, i) => !(i === 0 && /^(?:&(?:'\w+\s+)?(?:mut\s+)?|mut\s+)?(?:self|cls)\b|^this\s*:/.test(part)));
  const word = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
  for (const [index, part] of own.entries()) {
    const pattern = /^(?:\.\.\.)?\{([^}]*)\}/.exec(part);
    if (pattern) { if (word.test(pattern[1])) return { index, field: true, total: own.length }; continue; }
    // The name comes before the type, or after it (Java, C#, Go keeps it first).
    const head = part.replace(/=(?!>)[\s\S]*$/, '').replace(/:[\s\S]*$/, '');
    if (word.test(head)) return { index, field: false, total: own.length };
  }
  return null;
}

/** How one call treats the parameter: 'passes', 'omits' or 'unclear'. */
function judge(text, offset, name, parameter) {
  const open = text.indexOf('(', offset);
  const args = open < 0 || open - offset > 400 ? null : split(text, open);
  if (!args) return 'unclear';
  const keyword = new RegExp(`^${name}\\s*(?:=(?!=)|:)`);
  if (args.some(arg => keyword.test(arg))) return 'passes';
  if (args.some(arg => /^(?:\.\.\.|\*{1,2}\w)/.test(arg))) return 'unclear';
  const positional = args.filter(arg => !/^\w+\s*=(?![=>])/.test(arg));
  const own = positional[parameter.index];
  if (own === undefined) return 'omits';
  if (!parameter.field) return 'passes';
  if (!own.startsWith('{')) return 'unclear';
  if (new RegExp(`(?<![\\w$.])${name}\\s*[:,}]`).test(own)) return 'passes';
  return /\.\.\./.test(own) ? 'unclear' : 'omits';
}

/** @returns {{ text: string, data: object }} */
export function withoutParameter(index, symbol, name, sites, { implementations = [], values = [] } = {}) {
  const lines = (index.snapshot.contents[symbol.file] ?? '').split('\n');
  const source = lines.slice(symbol.startLine - 1, Math.min(symbol.endLine, symbol.startLine + 60)).join('\n');
  const at = source.search(new RegExp(`(?<![\\w$])${symbol.name.replace(/\$/g, '\\$')}(?![\\w$])`));
  const parameter = findParameter(source.slice(Math.max(0, at)), name);
  if (!parameter) return { text: `${symbol.qualifiedName} has no parameter "${name}".`, data: null };
  const seen = new Set();
  const calls = [];
  for (const site of sites) {
    const text = index.snapshot.contents[site.file] ?? '';
    const facts = (index.facts.get(site.file)?.calls ?? []).filter(call => call.line === site.line && (call.to === site.to || call.to === symbol.id || call.candidates?.includes(symbol.id) || call.member === symbol.name));
    for (const call of facts.length ? facts : [{ line: site.line, column: 1 }]) {
      const key = `${site.file}:${call.line}:${call.column}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let offset = 0;
      for (let line = 1; line < call.line; line++) offset = text.indexOf('\n', offset) + 1;
      const from = offset + Math.max(0, (call.column ?? 1) - 1);
      const named = text.slice(from, from + 600).search(new RegExp(`(?<![\\w$])${(call.construct ? '\\w+' : symbol.name).replace(/\$/g, '\\$')}\\s*(?:<[^()]*>)?\\s*\\(`));
      calls.push({ file: site.file, line: call.line, verdict: named < 0 ? 'unclear' : judge(text, from + named, name, parameter), code: cut((text.split('\n')[call.line - 1] ?? '').trim(), 120) });
    }
  }
  const of = verdict => calls.filter(call => call.verdict === verdict);
  const list = (title, items) => (items.length ? [`${title} (${items.length}):`, ...items.slice(0, 40).map(item => `  ${item.file}:${item.line}  ${item.code}`), ...(items.length > 40 ? [`  +${items.length - 40} more`] : [])] : []);
  const inside = lines.slice(symbol.startLine, symbol.endLine).filter(line => new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(line)).length;
  const last = parameter.index === parameter.total - 1;
  const out = [`${symbol.qualifiedName} without ${parameter.field ? 'field' : 'parameter'} "${name}"${parameter.field ? '' : ` (${parameter.index + 1} of ${parameter.total})`}: ${of('passes').length} of ${calls.length} call sites pass it.`,
    ...list(`Must change${!parameter.field && !last ? ', or every later argument shifts by one' : ''}`, of('passes')), ...list('Check by hand (spread, or an object built elsewhere)', of('unclear'))];
  if (of('omits').length) out.push(`Leave it out already: ${of('omits').length}`);
  if (inside) out.push(`${inside} line${inside === 1 ? '' : 's'} of its own body name it.`);
  if (implementations.length) out.push(`Same signature: ${implementations.slice(0, 10).join('; ')}`);
  if (values.length) out.push(`Passed as a value, so another function decides the arguments: ${values.slice(0, 8).map(use => `${use.file}:${use.line}`).join(', ')}`);
  return { text: out.join('\n'), data: { symbol: symbol.qualifiedName, parameter: name, calls: calls.map(({ code, ...call }) => call) } };
}
