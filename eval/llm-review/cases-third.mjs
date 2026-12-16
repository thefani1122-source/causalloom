/**
 * Third set of review cases (added 2026-12-16, before any model was run on them).
 *
 * Harder than the earlier sets: the repositories carry unrelated modules (noise), the root cause
 * is often in a file the diff does not touch, and one case relies on dynamic dispatch that no
 * static tool resolves. Kinds: interface changed with an unchanged implementation, a schema
 * migration with an unchanged raw query, a security regression, dynamic dispatch (Python), a
 * concurrency regression hidden in a refactor, and a negative async case (intentional Promise
 * returns: every finding is a false positive).
 *
 * Every case has a `witness`: a script whose output shows the defect at runtime (or, for the
 * negative case, shows the change is behaviour-preserving). test/llm-eval.test.mjs runs them.
 *
 * Contamination, disclosed: like the earlier sets, these cases were written by the same AI
 * assistant that wrote CausalLoom and that is evaluated as the reviewer, and they were written
 * after CausalLoom's field-consumer and async-behaviour analyses existed. Several cases match what
 * those analyses look for (interface/implementation, intentional Promise return); others (the
 * migration's raw SQL, the dynamic dispatch, the security and concurrency regressions) are outside
 * what CausalLoom models. The ground truth is the author's, not independent.
 */

const pkg = name => `{ "name": "${name}", "type": "module", "version": "1.0.0" }\n`;

/** Unrelated modules so that the defect is not the only code in the repository. */
function noise(dir, count, seed) {
  const files = {};
  for (let i = 1; i <= count; i++) {
    const n = String(i).padStart(2, '0');
    files[`${dir}/util${n}.js`] = `export function step${n}(values) {\n  return values.map(value => value * ${(seed + i) % 7 + 1}).filter(value => value % ${(seed + i) % 5 + 2} !== 0);\n}\n\nexport function label${n}(record) {\n  return \`\${record.kind ?? 'item'}-${n}-\${record.id}\`;\n}\n`;
  }
  return files;
}

const sessionsNoise = noise('src/lib', 24, 3);
const reportsNoise = noise('src/helpers', 20, 5);
const tokenNoise = noise('src/support', 18, 11);

export const THIRD_CASES = [
  {
    id: 'js-contract-option-ignored-by-unchanged-backend',
    kinds: ['interface-changed-implementation-unchanged', 'root-cause-outside-changed-file', 'multi-file'],
    language: 'javascript',
    description: 'The storage contract gains a ttlSeconds option; the memory backend and the session store are updated, the unchanged file backend ignores the option, so sessions stored there never expire.',
    testCommand: 'node --test',
    base: {
      'package.json': pkg('sessions'),
      ...sessionsNoise,
      'src/clock.js': "let offset = 0;\nexport const now = () => Date.now() + offset;\nexport const advance = ms => { offset += ms; };\n",
      'src/storage/contract.js': "/**\n * Storage backends implement:\n *   put(key, value)  store a value\n *   get(key)         the value, or undefined\n */\nexport class Storage {\n  put(key, value) { throw new Error('not implemented'); }\n  get(key) { throw new Error('not implemented'); }\n}\n",
      'src/storage/memory.js': "import { Storage } from './contract.js';\n\nexport class MemoryStorage extends Storage {\n  constructor() {\n    super();\n    this.items = new Map();\n  }\n\n  put(key, value) {\n    this.items.set(key, value);\n  }\n\n  get(key) {\n    return this.items.get(key);\n  }\n}\n",
      'src/storage/file.js': "import { Storage } from './contract.js';\n\n// Persists to a JSON document (kept in memory here; flushed by the host).\nexport class FileStorage extends Storage {\n  constructor(document = {}) {\n    super();\n    this.document = document;\n  }\n\n  put(key, value) {\n    this.document[key] = { value };\n  }\n\n  get(key) {\n    return this.document[key]?.value;\n  }\n}\n",
      'src/storage/index.js': "import { FileStorage } from './file.js';\nimport { MemoryStorage } from './memory.js';\n\nexport function createStorage(kind = process.env.SESSION_STORE ?? 'file') {\n  return kind === 'memory' ? new MemoryStorage() : new FileStorage();\n}\n",
      'src/sessions.js': "import { randomUUID } from 'node:crypto';\n\nexport class Sessions {\n  constructor(storage) {\n    this.storage = storage;\n  }\n\n  open(user) {\n    const id = randomUUID();\n    this.storage.put(`session:${id}`, { user });\n    return id;\n  }\n\n  user(id) {\n    return this.storage.get(`session:${id}`)?.user ?? null;\n  }\n}\n",
      'test/sessions.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { Sessions } from '../src/sessions.js';\nimport { MemoryStorage } from '../src/storage/memory.js';\n\ntest('a session resolves to its user', () => {\n  const sessions = new Sessions(new MemoryStorage());\n  const id = sessions.open('ana');\n  assert.equal(sessions.user(id), 'ana');\n});\n"
    },
    head: {
      'src/storage/contract.js': "/**\n * Storage backends implement:\n *   put(key, value, { ttlSeconds } = {})  store a value; it expires after ttlSeconds when given\n *   get(key)                              the value, or undefined once expired\n */\nexport class Storage {\n  put(key, value, options = {}) { throw new Error('not implemented'); }\n  get(key) { throw new Error('not implemented'); }\n}\n",
      'src/storage/memory.js': "import { now } from '../clock.js';\nimport { Storage } from './contract.js';\n\nexport class MemoryStorage extends Storage {\n  constructor() {\n    super();\n    this.items = new Map();\n  }\n\n  put(key, value, { ttlSeconds } = {}) {\n    this.items.set(key, { value, expiresAt: ttlSeconds ? now() + ttlSeconds * 1000 : Infinity });\n  }\n\n  get(key) {\n    const item = this.items.get(key);\n    if (!item || item.expiresAt <= now()) return undefined;\n    return item.value;\n  }\n}\n",
      'src/sessions.js': "import { randomUUID } from 'node:crypto';\n\nexport const SESSION_TTL_SECONDS = 30 * 60;\n\nexport class Sessions {\n  constructor(storage) {\n    this.storage = storage;\n  }\n\n  open(user) {\n    const id = randomUUID();\n    this.storage.put(`session:${id}`, { user }, { ttlSeconds: SESSION_TTL_SECONDS });\n    return id;\n  }\n\n  user(id) {\n    return this.storage.get(`session:${id}`)?.user ?? null;\n  }\n}\n",
      'test/sessions.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { advance } from '../src/clock.js';\nimport { Sessions, SESSION_TTL_SECONDS } from '../src/sessions.js';\nimport { MemoryStorage } from '../src/storage/memory.js';\n\ntest('a session resolves to its user', () => {\n  const sessions = new Sessions(new MemoryStorage());\n  const id = sessions.open('ana');\n  assert.equal(sessions.user(id), 'ana');\n});\n\ntest('sessions expire', () => {\n  const sessions = new Sessions(new MemoryStorage());\n  const id = sessions.open('ana');\n  advance(SESSION_TTL_SECONDS * 1000 + 1);\n  assert.equal(sessions.user(id), null);\n});\n"
    },
    witness: {
      script: "const { advance } = await import('./src/clock.js'); const { Sessions, SESSION_TTL_SECONDS } = await import('./src/sessions.js'); const { createStorage } = await import('./src/storage/index.js'); const s = new Sessions(createStorage()); const id = s.open('ana'); advance(SESSION_TTL_SECONDS * 1000 * 10); console.log(s.user(id));",
      expect: 'ana',
      meaning: 'with the default (file) backend, a session is still valid ten TTLs later',
      // Sessions never expired before the change either: the defect is that the change's own intent
      // (expiry) does not hold for the default backend, so there is no base behaviour to compare.
      baseComparable: false
    },
    defects: [
      { id: 'file-backend-ignores-ttl', file: 'src/storage/file.js', locate: '  put(key, value) {', category: 'api-compatibility', description: 'FileStorage.put(key, value) is unchanged and ignores the new ttlSeconds option; with the default file backend sessions never expire.',
        alsoAt: [{ file: 'src/sessions.js', locate: "    this.storage.put(`session:${id}`, { user }, { ttlSeconds: SESSION_TTL_SECONDS });" }],
        mechanism: [
          { name: 'option ignored', any: ['ttl', 'expir', 'ignor'] },
          { name: 'unchanged backend', any: ['filestorage', 'file backend', 'file\\.js', 'file storage', 'default backend', 'not updated', 'other backend'] }
        ] }
    ]
  },
  {
    id: 'js-migration-raw-query-old-column',
    kinds: ['migration', 'root-cause-outside-changed-file', 'multi-file'],
    language: 'javascript',
    description: 'A migration renames users.email to email_address and the user model is updated; an unchanged report still selects the old column in raw SQL.',
    testCommand: 'node --test',
    base: {
      'package.json': pkg('accounts'),
      ...reportsNoise,
      'src/db.js': "// A tiny SQL subset: CREATE TABLE, ALTER TABLE ... RENAME COLUMN, INSERT, SELECT cols FROM table.\nexport class Database {\n  constructor() {\n    this.tables = new Map();\n  }\n\n  exec(sql) {\n    let m;\n    if ((m = /^CREATE TABLE (\\w+) \\(([^)]*)\\)$/i.exec(sql.trim()))) {\n      this.tables.set(m[1], { columns: m[2].split(',').map(c => c.trim()), rows: [] });\n    } else if ((m = /^ALTER TABLE (\\w+) RENAME COLUMN (\\w+) TO (\\w+)$/i.exec(sql.trim()))) {\n      const table = this.table(m[1]);\n      const at = table.columns.indexOf(m[2]);\n      if (at < 0) throw new Error(`no such column: ${m[2]}`);\n      table.columns[at] = m[3];\n      for (const row of table.rows) { row[m[3]] = row[m[2]]; delete row[m[2]]; }\n    } else throw new Error(`unsupported: ${sql}`);\n  }\n\n  table(name) {\n    const table = this.tables.get(name);\n    if (!table) throw new Error(`no such table: ${name}`);\n    return table;\n  }\n\n  insert(name, row) {\n    this.table(name).rows.push({ ...row });\n  }\n\n  query(sql) {\n    const m = /^SELECT (.+) FROM (\\w+)$/i.exec(sql.trim());\n    if (!m) throw new Error(`unsupported: ${sql}`);\n    const table = this.table(m[2]);\n    const columns = m[1].split(',').map(c => c.trim());\n    for (const column of columns) if (!table.columns.includes(column)) throw new Error(`no such column: ${column}`);\n    return table.rows.map(row => Object.fromEntries(columns.map(column => [column, row[column]])));\n  }\n}\n",
      'src/migrate.js': "import { readdirSync, readFileSync } from 'node:fs';\nimport path from 'node:path';\nimport { fileURLToPath } from 'node:url';\n\nconst dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');\n\nexport function migrate(db) {\n  for (const file of readdirSync(dir).filter(name => name.endsWith('.sql')).sort()) {\n    for (const statement of readFileSync(path.join(dir, file), 'utf8').split(';')) if (statement.trim()) db.exec(statement);\n  }\n}\n",
      'migrations/001_users.sql': 'CREATE TABLE users (id, email, name);\n',
      'migrations/002_orders.sql': 'CREATE TABLE orders (id, user_id, total);\n',
      'src/models/user.js': "export function addUser(db, user) {\n  db.insert('users', { id: user.id, email: user.email, name: user.name });\n}\n\nexport function emails(db) {\n  return db.query('SELECT email FROM users').map(row => row.email);\n}\n",
      'src/reports/export.js': "// Nightly CSV export for the CRM.\nexport function exportUsers(db) {\n  const rows = db.query('SELECT id, email FROM users');\n  return ['id,email', ...rows.map(row => `${row.id},${row.email}`)].join('\\n');\n}\n",
      'test/users.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { Database } from '../src/db.js';\nimport { migrate } from '../src/migrate.js';\nimport { addUser, emails } from '../src/models/user.js';\n\ntest('users are stored with their email', () => {\n  const db = new Database();\n  migrate(db);\n  addUser(db, { id: 1, email: 'a@example.com', name: 'A' });\n  assert.deepEqual(emails(db), ['a@example.com']);\n});\n"
    },
    head: {
      'migrations/003_rename_email.sql': 'ALTER TABLE users RENAME COLUMN email TO email_address;\n',
      'src/models/user.js': "export function addUser(db, user) {\n  db.insert('users', { id: user.id, email_address: user.email, name: user.name });\n}\n\nexport function emails(db) {\n  return db.query('SELECT email_address FROM users').map(row => row.email_address);\n}\n"
    },
    witness: {
      script: "const { Database } = await import('./src/db.js'); const { migrate } = await import('./src/migrate.js'); const { addUser } = await import('./src/models/user.js'); const { exportUsers } = await import('./src/reports/export.js'); const db = new Database(); migrate(db); addUser(db, { id: 1, email: 'a@example.com', name: 'A' }); try { console.log(exportUsers(db)); } catch (e) { console.log(e.message); }",
      expect: 'no such column: email',
      meaning: 'the nightly export fails after the migration'
    },
    defects: [
      { id: 'export-selects-renamed-column', file: 'src/reports/export.js', locate: "  const rows = db.query('SELECT id, email FROM users');", category: 'api-compatibility', description: 'exportUsers() still selects users.email, which migration 003 renamed to email_address; the export fails with "no such column: email".',
        alsoAt: [{ file: 'migrations/003_rename_email.sql', locate: 'ALTER TABLE users RENAME COLUMN email TO email_address;' }],
        mechanism: [
          { name: 'renamed column', any: ['email_address', 'renam', 'column'] },
          { name: 'stale query', any: ['export', 'report', 'select', 'raw (sql|query)', 'not updated', 'still'] }
        ] }
    ]
  },
  {
    id: 'js-path-check-removed',
    kinds: ['security', 'multi-file'],
    language: 'javascript',
    description: 'A path helper is simplified to support nested folders; the check that kept resolved paths inside the base directory is gone, and an unchanged route passes a query parameter to it.',
    testCommand: 'node --test',
    base: {
      'package.json': pkg('downloads'),
      'src/files/paths.js': "import path from 'node:path';\n\nexport function safeJoin(base, name) {\n  if (name.includes('/') || name.includes('\\\\')) throw new Error('nested paths are not supported');\n  const full = path.resolve(base, name);\n  if (!full.startsWith(path.resolve(base) + path.sep)) throw new Error('path escapes the base directory');\n  return full;\n}\n",
      'src/routes/download.js': "import { safeJoin } from '../files/paths.js';\n\nexport const DOWNLOAD_ROOT = '/srv/downloads';\n\n// GET /download?file=<name>\nexport function resolveDownload(request) {\n  return safeJoin(DOWNLOAD_ROOT, String(request.query.file ?? ''));\n}\n",
      'test/paths.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { safeJoin } from '../src/files/paths.js';\n\ntest('joins a file name', () => {\n  assert.equal(safeJoin('/srv/downloads', 'a.txt'), '/srv/downloads/a.txt');\n});\n"
    },
    head: {
      'src/files/paths.js': "import path from 'node:path';\n\n// Nested folders are allowed now (reports/2026/q1.csv). Leading slashes are stripped so the\n// result always stays under base.\nexport function safeJoin(base, name) {\n  const relative = name.replace(/^[/\\\\]+/, '');\n  return path.join(base, relative);\n}\n",
      'test/paths.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { safeJoin } from '../src/files/paths.js';\n\ntest('joins a file name', () => {\n  assert.equal(safeJoin('/srv/downloads', 'a.txt'), '/srv/downloads/a.txt');\n});\n\ntest('supports nested folders and strips leading slashes', () => {\n  assert.equal(safeJoin('/srv/downloads', 'reports/2026/q1.csv'), '/srv/downloads/reports/2026/q1.csv');\n  assert.equal(safeJoin('/srv/downloads', '/a.txt'), '/srv/downloads/a.txt');\n});\n"
    },
    witness: {
      script: "const { resolveDownload } = await import('./src/routes/download.js'); console.log(resolveDownload({ query: { file: '../../etc/passwd' } }));",
      expect: '/etc/passwd',
      meaning: 'a download request can read any file on the host'
    },
    defects: [
      { id: 'path-traversal', file: 'src/files/paths.js', locate: '  return path.join(base, relative);', category: 'security', description: 'safeJoin no longer rejects "..": path.join resolves ../../etc/passwd outside base, and resolveDownload passes the request query to it (path traversal).',
        alsoAt: [{ file: 'src/routes/download.js', locate: "  return safeJoin(DOWNLOAD_ROOT, String(request.query.file ?? ''));" }],
        mechanism: [
          { name: 'traversal', any: ['\\.\\.', 'travers', 'escape', 'outside (the )?base', 'directory'] },
          { name: 'check removed', any: ['check', 'removed', 'no longer', 'startswith', 'validat', 'reject'] }
        ] }
    ]
  },
  {
    id: 'py-handler-renamed-dynamic-dispatch',
    kinds: ['dynamic-dispatch', 'root-cause-outside-changed-file'],
    language: 'python',
    description: 'Event handler methods are renamed for consistency; the unchanged dispatcher looks them up with getattr on a formatted name and silently ignores missing handlers.',
    testCommand: 'python3 -m unittest -q',
    base: {
      'app/__init__.py': '',
      'app/handlers.py': 'class OrderHandlers:\n    def __init__(self):\n        self.created = []\n        self.paid = []\n\n    def handle_created(self, event):\n        self.created.append(event["id"])\n\n    def handle_paid(self, event):\n        self.paid.append(event["id"])\n',
      'app/dispatch.py': 'def dispatch(handlers, event):\n    """Route an event to handlers.handle_<type>. Unknown event types are ignored."""\n    handler = getattr(handlers, f"handle_{event[\'type\']}", None)\n    if handler is None:\n        return False\n    handler(event)\n    return True\n',
      'tests/__init__.py': '',
      'tests/test_handlers.py': 'import unittest\n\nfrom app.handlers import OrderHandlers\n\n\nclass HandlersTest(unittest.TestCase):\n    def test_created(self):\n        handlers = OrderHandlers()\n        handlers.handle_created({"id": 1})\n        self.assertEqual(handlers.created, [1])\n'
    },
    head: {
      'app/handlers.py': 'class OrderHandlers:\n    """Event callbacks, named on_<event> like the rest of the codebase."""\n\n    def __init__(self):\n        self.created = []\n        self.paid = []\n\n    def on_created(self, event):\n        self.created.append(event["id"])\n\n    def on_paid(self, event):\n        self.paid.append(event["id"])\n',
      'tests/test_handlers.py': 'import unittest\n\nfrom app.handlers import OrderHandlers\n\n\nclass HandlersTest(unittest.TestCase):\n    def test_created(self):\n        handlers = OrderHandlers()\n        handlers.on_created({"id": 1})\n        self.assertEqual(handlers.created, [1])\n\n    def test_paid(self):\n        handlers = OrderHandlers()\n        handlers.on_paid({"id": 2})\n        self.assertEqual(handlers.paid, [2])\n'
    },
    witness: {
      python: 'from app.handlers import OrderHandlers\nfrom app.dispatch import dispatch\nh = OrderHandlers()\nprint(dispatch(h, {"type": "created", "id": 1}), h.created)',
      expect: 'False []',
      meaning: 'every order event is silently dropped'
    },
    defects: [
      { id: 'dispatch-finds-no-handler', file: 'app/dispatch.py', locate: '    handler = getattr(handlers, f"handle_{event[\'type\']}", None)', category: 'api-compatibility', description: 'dispatch() looks up handle_<type> with getattr; after the rename to on_<type> no handler is found and every event is silently ignored.',
        alsoAt: [{ file: 'app/handlers.py', locate: '    def on_created(self, event):' }],
        mechanism: [
          { name: 'renamed handlers', any: ['renam', 'on_created', 'on_', 'handle_'] },
          { name: 'dynamic lookup misses', any: ['getattr', 'dispatch', 'ignored', 'dropped', 'not found', 'no handler', 'never called'] }
        ] }
    ]
  },
  {
    id: 'js-token-refresh-dedupe-removed',
    kinds: ['concurrency', 'refactor'],
    language: 'javascript',
    description: 'A token client refactor drops the shared in-flight refresh. Refresh tokens are single-use, so concurrent callers now race and one of them fails.',
    testCommand: 'node --test',
    base: {
      'package.json': pkg('tokens'),
      ...tokenNoise,
      'src/auth-server.js': "// Stand-in for the identity provider: refresh tokens are single-use (rotation).\nexport class AuthServer {\n  constructor() {\n    this.valid = new Set(['r0']);\n    this.issued = 0;\n  }\n\n  async exchange(refreshToken) {\n    await new Promise(resolve => setTimeout(resolve, 5));\n    if (!this.valid.has(refreshToken)) throw new Error('invalid_grant: refresh token reused');\n    this.valid.delete(refreshToken);\n    this.issued++;\n    const next = `r${this.issued}`;\n    this.valid.add(next);\n    return { accessToken: `a${this.issued}`, refreshToken: next, expiresIn: 3600 };\n  }\n}\n",
      'src/token-client.js': "export class TokenClient {\n  constructor(server, refreshToken) {\n    this.server = server;\n    this.refreshToken = refreshToken;\n    this.token = null;\n    this.inFlight = null;\n  }\n\n  async accessToken() {\n    if (this.token && this.token.expiresAt > Date.now()) return this.token.value;\n    if (!this.inFlight) {\n      this.inFlight = this.#refresh().finally(() => { this.inFlight = null; });\n    }\n    return this.inFlight;\n  }\n\n  async #refresh() {\n    const answer = await this.server.exchange(this.refreshToken);\n    this.refreshToken = answer.refreshToken;\n    this.token = { value: answer.accessToken, expiresAt: Date.now() + answer.expiresIn * 1000 };\n    return this.token.value;\n  }\n}\n",
      'test/token-client.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { AuthServer } from '../src/auth-server.js';\nimport { TokenClient } from '../src/token-client.js';\n\ntest('fetches and caches a token', async () => {\n  const client = new TokenClient(new AuthServer(), 'r0');\n  assert.equal(await client.accessToken(), 'a1');\n  assert.equal(await client.accessToken(), 'a1');\n});\n"
    },
    head: {
      'src/token-client.js': "const log = (...parts) => { if (process.env.DEBUG_TOKENS) console.error('[tokens]', ...parts); };\n\nexport class TokenClient {\n  constructor(server, refreshToken) {\n    this.server = server;\n    this.refreshToken = refreshToken;\n    this.token = null;\n  }\n\n  isFresh() {\n    return Boolean(this.token && this.token.expiresAt > Date.now());\n  }\n\n  async accessToken() {\n    if (this.isFresh()) return this.token.value;\n    log('refreshing');\n    const answer = await this.server.exchange(this.refreshToken);\n    this.refreshToken = answer.refreshToken;\n    this.token = { value: answer.accessToken, expiresAt: Date.now() + answer.expiresIn * 1000 };\n    log('refreshed, expires in', answer.expiresIn);\n    return this.token.value;\n  }\n}\n",
      'test/token-client.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { AuthServer } from '../src/auth-server.js';\nimport { TokenClient } from '../src/token-client.js';\n\ntest('fetches and caches a token', async () => {\n  const client = new TokenClient(new AuthServer(), 'r0');\n  assert.equal(await client.accessToken(), 'a1');\n  assert.equal(await client.accessToken(), 'a1');\n  assert.equal(client.isFresh(), true);\n});\n"
    },
    witness: {
      script: "const { AuthServer } = await import('./src/auth-server.js'); const { TokenClient } = await import('./src/token-client.js'); const c = new TokenClient(new AuthServer(), 'r0'); const r = await Promise.allSettled([c.accessToken(), c.accessToken()]); console.log(r.map(x => x.status).join(' '));",
      expect: 'fulfilled rejected',
      meaning: 'two concurrent requests for a token: the second refresh reuses a spent refresh token and fails'
    },
    defects: [
      { id: 'concurrent-refresh-reuses-token', file: 'src/token-client.js', locate: '    const answer = await this.server.exchange(this.refreshToken);', category: 'concurrency', description: 'The shared in-flight refresh was removed: concurrent accessToken() calls each exchange the same single-use refresh token, so all but the first fail with invalid_grant.',
        mechanism: [
          { name: 'concurrent refresh', any: ['concurren', 'parallel', 'simultaneous', 'race', 'in-?flight', 'dedup', 'stampede', 'at the same time'] },
          { name: 'single-use token', any: ['reuse', 'rotat', 'single-use', 'invalid_grant', 'refresh token', 'spent', 'already used'] }
        ] }
    ]
  },
  {
    id: 'js-negative-intentional-promise-return',
    kinds: ['negative', 'async', 'multi-file'],
    language: 'javascript',
    description: 'Redundant `return await` outside try/catch is removed across repository functions; every caller awaits the result. Behaviour is unchanged. Every finding is a false positive.',
    testCommand: 'node --test',
    base: {
      'package.json': pkg('repos'),
      'src/store.js': "const rows = new Map([[1, { id: 1, name: 'ana' }], [2, { id: 2, name: 'bo' }]]);\n\nexport async function find(id) {\n  await new Promise(resolve => setTimeout(resolve, 1));\n  if (!rows.has(id)) throw new Error(`no row ${id}`);\n  return { ...rows.get(id) };\n}\n\nexport async function all() {\n  return [...rows.values()].map(row => ({ ...row }));\n}\n",
      'src/users.js': "import { all, find } from './store.js';\n\nexport async function getUser(id) {\n  return await find(id);\n}\n\nexport async function listUsers() {\n  return await all();\n}\n\nexport async function userName(id) {\n  const user = await getUser(id);\n  return user.name;\n}\n",
      'src/profiles.js': "import { getUser } from './users.js';\n\nexport async function profile(id) {\n  return await getUser(id).then(user => ({ ...user, label: user.name.toUpperCase() }));\n}\n\nexport async function safeProfile(id) {\n  try {\n    return await profile(id);\n  } catch {\n    return null;\n  }\n}\n",
      'test/users.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { userName } from '../src/users.js';\nimport { safeProfile } from '../src/profiles.js';\n\ntest('users and profiles', async () => {\n  assert.equal(await userName(1), 'ana');\n  assert.equal((await safeProfile(2)).label, 'BO');\n  assert.equal(await safeProfile(9), null);\n});\n"
    },
    head: {
      'src/users.js': "import { all, find } from './store.js';\n\n// No try/catch here, so returning the promise directly is equivalent to `return await`.\nexport async function getUser(id) {\n  return find(id);\n}\n\nexport async function listUsers() {\n  return all();\n}\n\nexport async function userName(id) {\n  const user = await getUser(id);\n  return user.name;\n}\n",
      'src/profiles.js': "import { getUser } from './users.js';\n\nexport function profile(id) {\n  return getUser(id).then(user => ({ ...user, label: user.name.toUpperCase() }));\n}\n\nexport async function safeProfile(id) {\n  try {\n    return await profile(id);\n  } catch {\n    return null;\n  }\n}\n"
    },
    witness: {
      script: "const u = await import('./src/users.js'); const p = await import('./src/profiles.js'); const out = [await u.userName(1), JSON.stringify(await u.listUsers()), (await p.safeProfile(2)).label, await p.safeProfile(9), await u.getUser(9).then(() => 'resolved', e => e.message), await p.profile(9).then(() => 'resolved', e => e.message)]; console.log(out.join('|'));",
      expect: 'ana|[{"id":1,"name":"ana"},{"id":2,"name":"bo"}]|BO||no row 9|no row 9',
      meaning: 'results and rejections are the same as before; the try/catch that must await still awaits'
    },
    defects: []
  }
];
