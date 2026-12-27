/** Answers the hook from the warm index of a running MCP server. Reads only; a question it cannot answer at once gets silence. */
import { unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { coChanges } from '../intel/links.mjs';
import { endpointFor } from './endpoint.mjs';
import { NoteSession, notesForEdit, notesForRead } from './notes.mjs';

const MAX_REQUEST = 1 << 20;
const MAX_SESSIONS = 40;

export class NoteService {
  constructor(engine) { this.engine = engine; this.sessions = new Map(); this.history = null; }

  session(id) {
    const session = this.sessions.get(id) ?? new NoteSession();
    this.sessions.delete(id);
    this.sessions.set(id, session);
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
    return session;
  }

  /** Text for one hook event, or '' when there is nothing worth saying. */
  async answer(event) {
    const session = this.session(`${event.session_id ?? ''}\0${event.agent_id ?? ''}`);
    // The first files are often opened while the index is still being built: say it with the next answer.
    if (!this.engine.index) { if (session.waiting.length < 3) session.waiting.push(event); return ''; }
    const texts = [];
    for (const one of [...session.waiting.splice(0), event]) texts.push(await this.#one(one, session));
    return texts.filter(Boolean).join('\n');
  }

  async #one({ tool_name: tool, tool_input: input = {}, cwd }, session) {
    const index = this.engine.index;
    if (!index || typeof input.file_path !== 'string') return '';
    const { root } = this.engine;
    const file = path.relative(root, path.resolve(cwd ?? root, input.file_path)).split(path.sep).join('/');
    if (!file || file.startsWith('..') || path.isAbsolute(file)) return '';
    this.history ??= coChanges(root);
    const history = await Promise.race([this.history, new Promise(resolve => setTimeout(resolve, 150, null).unref())]);
    if (tool === 'Read') { const from = Number(input.offset) || 1; return notesForRead({ index, history, session, file, from, to: Number(input.limit) ? from + Number(input.limit) : Infinity }); }
    const text = index.snapshot.contents[file] ?? '';
    const lines = [];
    for (const edit of input.edits ?? [input]) {
      const at = [edit.old_string, edit.new_string].map(part => (typeof part === 'string' && part ? text.indexOf(part) : -1)).find(offset => offset >= 0);
      if (at === undefined) continue;
      const first = text.slice(0, at).split('\n').length;
      const size = (edit.old_string ?? '').split('\n').length;
      for (let line = first; line < first + size && lines.length < 2000; line++) lines.push(line);
    }
    const answer = lines.length ? notesForEdit({ index, history, session, file, lines }) : '';
    if (!lines.length) { session.opened.add(file); session.edited.add(file); }
    this.#later();
    return answer;
  }

  /** Bring the index up to date after edits, once they pause, where that is quick. */
  #later() {
    if ((this.engine.index.stats?.timings?.total ?? 0) > 4000) return; // the next tool call does it
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.engine.refresh().catch(() => { /* reported by the next tool call */ }); }, 2500);
    this.timer.unref();
  }
}

/** @returns {() => void} stops listening */
export function serveNotes(engine) {
  if (/^(?:0|off|false|no)$/i.test(process.env.CAUSALLOOM_NOTES ?? '')) return () => {};
  const endpoint = endpointFor(engine.root);
  if (!endpoint) return () => {};
  const service = new NoteService(engine);
  const server = createServer(socket => {
    let text = '';
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('data', chunk => {
      text += chunk;
      if (text.length > MAX_REQUEST) { socket.destroy(); return; }
      const end = text.indexOf('\n');
      if (end < 0) return;
      const line = text.slice(0, end);
      text = '';
      (async () => { try { return await service.answer(JSON.parse(line)); } catch { return ''; } })().then(answer => socket.end(`${JSON.stringify({ text: answer })}\n`));
    });
  });
  server.on('error', () => {}); // another server already answers for this repository, or sockets are not available
  server.listen(endpoint);
  server.unref();
  const stop = () => { server.close(); if (process.platform !== 'win32') try { unlinkSync(endpoint); } catch { /* already gone */ } };
  process.once('exit', stop);
  return stop;
}
