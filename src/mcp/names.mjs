/**
 * `explain` for names that are not symbols: an environment variable, a table,
 * a column, an event, a route. Answers who defines them and who uses them.
 */
import { linksOf, matches, segments } from '../intel/links.mjs';

const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** @returns {string|null} */
export function explainName(index, text) {
  const links = linksOf(index);
  const name = text.trim();
  const line = end => `  ${end.file}:${end.line}  ${cut(((links.contents.get(end.file) ?? index.snapshot.contents[end.file] ?? '').split('\n')[end.line - 1] ?? '').trim(), 120)}`;
  const list = (title, ends, max = 20) => { const seen = new Set(); const all = ends.filter(end => !seen.has(`${end.file}:${end.line}`) && seen.add(`${end.file}:${end.line}`)); return all.length ? [`${title} (${all.length}):`, ...all.slice(0, max).map(line), ...(all.length > max ? [`  +${all.length - max} more`] : [])] : []; };
  const out = [];

  const route = /^(?:(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+)?(\/\S+)$/i.exec(name);
  if (route) {
    const method = route[1]?.toUpperCase();
    const parts = segments(route[2]);
    const same = end => (!method || !end.method || end.method === method) && (end.parts.join('/') === parts.join('/') || matches(end.parts, parts) || matches(parts, end.parts));
    const defs = links.routes.def.filter(same).slice(0, 12);
    for (const end of defs) {
      const handler = index.fileSymbols.has(end.file) ? index.enclosingSymbol(end.file, end.line) : null;
      out.push(`${end.method ?? 'any'} ${end.text} — ${end.file}:${end.line}${handler && handler.kind !== 'module' ? `, ${handler.qualifiedName}` : ''}`);
      out.push(...list('Requested by', links.partners(end)), ...list('Tested by', links.testsOf(end), 8), ...(links.partners(end).length ? [] : ['  no request to it found in this repository']));
    }
    if (!defs.length) { const uses = links.routes.use.filter(same); if (uses.length) out.push(`No route for ${name} found here. If the server is another checkout, start CausalLoom with --with <its directory>.`, ...list('Requested by', uses)); }
    return out.length ? out.join('\n') : null;
  }

  const env = links.named('env', name);
  if (env.use.length || env.def.length) {
    out.push(`${name} — environment variable${env.def.length ? '' : ', not listed in an .env.example'}`, ...list('Listed in', env.def), ...list('Read by', env.use));
    const known = new Set([...env.use, ...env.def].map(end => `${end.file}:${end.line}`));
    out.push(...list('Also named in', mentions(links, name).filter(end => !known.has(`${end.file}:${end.line}`)), 15));
    return out.join('\n');
  }

  const event = links.named('event', name);
  if (event.use.length || event.def.length) return [`"${name}" — event or queue`, ...list('Sent by', event.use), ...list('Handled by', event.def), ...(event.use.length ? [] : ['No sender found.']), ...(event.def.length ? [] : ['No handler found.'])].join('\n');

  const lower = name.toLowerCase();
  const columns = [...links.index.keys()].filter(key => key.startsWith('column\0')).map(key => key.slice(7)).filter(key => key === lower || key.endsWith(`.${lower}`));
  if (columns.length) {
    for (const key of columns.slice(0, 4)) {
      const [table, column] = key.split('.');
      const readers = links.readersOf(table, column);
      out.push(`${key} — column`, ...list('Defined in', [...links.named('column', key).def, ...links.named('column-gone', key).def], 8), ...list(`Named in code that uses ${table}`, readers.filter(item => item.near)), ...list('Named elsewhere, perhaps for something else', readers.filter(item => !item.near), 10));
    }
    if (columns.length > 4) out.push(`Also a column of: ${columns.slice(4, 20).map(key => key.split('.')[0]).join(', ')}. Ask for table.${lower}.`);
    return out.join('\n');
  }

  const table = links.named('table', lower);
  if (table.def.length) {
    const own = [...links.index].filter(([key]) => key.startsWith(`column\0${lower}.`)).map(([key]) => key.split('.')[1]);
    return [`${lower} — table`, ...list('Defined in', table.def), ...(own.length ? [`Columns: ${own.slice(0, 40).join(', ')}`] : []), ...list('Queried by', table.use)].join('\n');
  }
  return null;
}

/** Lines that contain a word, for a name nothing else explains. */
export function mentions(links, name) {
  if (!/^[\w$.:/-]{3,}$/.test(name)) return [];
  const word = new RegExp(`(?<![\\w$])${name.replace(/[$.\\/]/g, '\\$&')}(?![\\w$])`);
  const out = [];
  for (const [file, text] of links.contents) if (text.includes(name) && !/\.json$/.test(file)) text.split('\n').forEach((line, i) => { if (word.test(line)) out.push({ file, line: i + 1 }); });
  return out;
}
