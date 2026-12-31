/**
 * What an answer cannot know. An empty caller list reads like "safe to change",
 * so the places the index did not look at are named beside it: skipped files,
 * languages without an adapter, components that are only searched as text, and
 * imports whose path is computed at run time.
 */
import path from 'node:path';

const OTHER_CODE = { '.dart': 'Dart', '.scala': 'Scala', '.lua': 'Lua', '.ex': 'Elixir', '.exs': 'Elixir', '.erl': 'Erlang', '.hs': 'Haskell', '.sh': 'shell', '.zig': 'Zig', '.m': 'Objective-C', '.mm': 'Objective-C', '.r': 'R', '.jl': 'Julia', '.pl': 'Perl', '.clj': 'Clojure', '.fs': 'F#', '.vb': 'Visual Basic', '.sol': 'Solidity', '.astro': 'Astro' };
const COMPONENT = /\.(?:vue|svelte)$/;
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** One line about everything that was left out of the index, or ''. */
export function notIndexed(index) {
  const { entries, omitted } = index.snapshot;
  const skipped = { 'build output': new Map(), 'vendored code': new Map() };
  const languages = new Map();
  let components = 0;
  for (const entry of entries.values()) {
    const kind = entry.primary === 'build-output' ? 'build output' : entry.primary === 'vendored' ? 'vendored code' : null;
    if (kind && !entry.read) { if (entry.language !== 'other') { const dir = topFolder(entry.path); skipped[kind].set(dir, (skipped[kind].get(dir) ?? 0) + 1); } continue; }
    const other = OTHER_CODE[path.posix.extname(entry.path).toLowerCase()];
    if (other) languages.set(other, (languages.get(other) ?? 0) + 1);
    if (COMPONENT.test(entry.path)) components++;
  }
  const parts = [];
  for (const [kind, dirs] of Object.entries(skipped)) if (dirs.size) { const total = [...dirs.values()].reduce((a, b) => a + b, 0); parts.push(`${plural(total, 'file')} of ${kind} (${[...dirs.keys()].slice(0, 4).join(', ')}${dirs.size > 4 ? ` +${dirs.size - 4}` : ''})`); }
  for (const [name, count] of [...languages].sort((a, b) => b[1] - a[1]).slice(0, 5)) parts.push(`${plural(count, `${name} file`)}`);
  const lost = (omitted?.files ?? 0) + (omitted?.beyondFileLimit ?? 0);
  if (lost) parts.push(`${plural(lost, 'file')} (symlink or over the size limit)`);
  if (omitted?.excluded) parts.push(`${plural(omitted.excluded, 'file')} excluded by .causalloom.json`);
  if (components) parts.push(`calls inside ${plural(components, 'Vue or Svelte component')} (searched as text only)`);
  const problem = omitted?.configProblem ? `${omitted.configProblem}. ` : '';
  return problem + (parts.length ? `Not in the index: ${parts.join('; ')}. Files git ignores are not looked at.` : '');
}
function topFolder(file) { const match = /^((?:[^/]+\/)*?(?:dist|build|out|target|coverage|\.next|node_modules|vendor|vendored|third[_-]party|bower_components|external)\/)/i.exec(file); return match?.[1] ?? file; }

/** Why one path is missing from the index. */
export function whyNotIndexed(index, file) {
  const entry = index.snapshot.entries.get(file);
  if (!entry) return null;
  if (entry.primary === 'build-output' && !entry.read) return `${file} was taken for build output and is not indexed. Read it directly.`;
  if (entry.primary === 'vendored' && !entry.read) return `${file} is in a folder of third-party code and is not indexed. Read it directly.`;
  if (index.snapshot.omitted?.tooLarge?.includes(file)) return `${file} is over the size limit and is not indexed. Read it directly.`;
  return `${file} is in the repository, but its language is not indexed (TypeScript, JavaScript, Python, Rust, Go, Java, Kotlin, C#, PHP, Ruby, Swift, C and C++ are). Read it directly.`;
}

const computed = new WeakMap();
/** `import(`./jobs/${name}.js`)` and `require(path)`: which file runs is known only at run time. */
export function computedImports(index) {
  if (computed.has(index)) return computed.get(index);
  const out = [];
  for (const [file, text] of Object.entries(index.snapshot.contents)) {
    const js = /\.[cm]?[jt]sx?$/.test(file);
    if (!js && !file.endsWith('.py')) continue;
    if (!/\bimport\(|\brequire\(|import_module\(|__import__\(/.test(text)) continue;
    for (const match of text.matchAll(js ? /(?<![.\w])(?:import|require)\(\s*(?:\/\*.*?\*\/\s*)?(?!\s*(?:["'][^"'\n]*["']|`[^`$\n]*`|\/\*|\)))([^\n)]{1,120})/g : /\b(?:import_module|__import__)\(\s*(?!["'][^"'{\n]*["']\s*[,)])([^\n)]{1,120})/g)) {
      const start = text.lastIndexOf('\n', match.index) + 1;
      if (/^\s*(?:\/\/|\*|#)/.test(text.slice(start, match.index + 1)) || /\b(?:function|import type)\s*$/.test(text.slice(start, match.index))) continue;
      const fixed = /^[`"']((?:\.{1,2}\/)[^`"'$]*)/.exec(match[1])?.[1];
      const folder = js && fixed ? path.posix.join(path.posix.dirname(file), fixed.replace(/[^/]*$/, '')) : null;
      out.push({ file, line: text.slice(0, match.index).split('\n').length, folder: folder && !folder.startsWith('..') ? folder.replace(/\/?$/, '/') : null, text: match[0].replace(/\s+/g, ' ') });
    }
  }
  computed.set(index, out);
  return out;
}

/** What could still reach a symbol although the caller list does not show it. */
export function hiddenCallers(index, symbol) {
  const out = [];
  const loads = computedImports(index).filter(item => item.folder && symbol.file.startsWith(item.folder) && item.file !== symbol.file);
  if (loads.length && symbol.exported) out.push(`${symbol.file} may also be loaded by a computed import at ${loads.slice(0, 3).map(item => `${item.file}:${item.line}`).join(', ')}`);
  if (/^[A-Za-z_$][\w$]{2,}$/.test(symbol.name) && symbol.exported) {
    const target = symbol.file.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '');
    const named = [];
    for (const [file, text] of Object.entries(index.snapshot.contents)) {
      if (!COMPONENT.test(file) || !text.includes(symbol.name)) continue;
      for (const match of text.matchAll(/\bimport\s+(?!type\b)([^'";]*?)\s*from\s*["']([^"']+)["']/g)) {
        // `$lib/api`, `@/api` and `../../api` all end in the path of the file.
        const tail = match[2].replace(/^(?:\.{1,2}\/|[@~$][\w-]*\/)+/, '').replace(/\.[cm]?[jt]s$/, '').replace(/\/index$/, '');
        if (target !== tail && !target.endsWith(`/${tail}`)) continue;
        const local = new RegExp(`(?<![\\w$])${symbol.name.replace(/\$/g, '\\$')}(?:\\s+as\\s+([\\w$]+))?(?![\\w$])`).exec(match[1]);
        if (!local) continue;
        const word = new RegExp(`(?<![\\w$.])${(local[1] ?? symbol.name).replace(/\$/g, '\\$')}(?![\\w$])`);
        const rest = text.slice(match.index + match[0].length);
        const use = word.exec(rest);
        if (use) named.push(`${file}:${text.slice(0, match.index + match[0].length + use.index).split('\n').length}`);
        break;
      }
    }
    if (named.length) out.push(`imported and used by ${plural(named.length, 'Vue or Svelte component')}, whose calls are not followed: ${named.slice(0, 6).join(', ')}${named.length > 6 ? ` +${named.length - 6}` : ''}`);
  }
  return out;
}
