/**
 * Versioned, deterministic benchmark corpus.
 * These fixtures measure whether the static engine extracts a source-to-effect
 * candidate. They do not measure exploitability or real-world review accuracy.
 */
export const BENCHMARK = {
  schema: 'causalloom.eval.v1',
  description: 'Synthetic adversarial source-to-effect extraction benchmark',
  cases: [
    {
      id: 'direct-request-db-insert', expected: true,
      files: { 'src/route.ts': 'export async function create(req, db) { await db.users.insert(req.body); }' }
    },
    {
      id: 'cross-file-argument-flow', expected: true,
      files: {
        'src/route.ts': "import { persist } from './store'; export function create(req, db) { return persist(req.body, db); }",
        'src/store.ts': 'export function persist(payload, db) { return db.users.insert(payload); }'
      }
    },
    {
      id: 'nested-return-wrapper', expected: true,
      files: {
        'src/route.ts': 'function echo(value) { return value; } function wrap(value) { return echo(value); } export function create(req, db) { const payload = wrap(req.body); db.users.insert(payload); }'
      }
    },
    {
      id: 'captured-closure', expected: true,
      files: {
        'src/route.ts': 'export async function create(req, db) { const payload = req.body; await db.transaction(async tx => { await tx.users.insert(payload); }); }'
      }
    },
    {
      id: 'field-sensitive-unguarded-sibling', expected: true,
      files: {
        'src/route.ts': 'export function update(req, db) { const { email, role } = req.body; if (!validateEmail(email)) throw new Error(); db.users.update({ email, role }); }'
      }
    },
    {
      id: 'supabase-awaited-mutation', expected: true,
      files: {
        'src/route.ts': "export async function update(req, supabase) { await supabase.from('users').update(req.body).eq('id', req.params.id); }"
      }
    },
    {
      id: 'drizzle-awaited-builder', expected: true,
      files: {
        'src/route.ts': 'export async function create(req, db) { await db.insert(users).values(req.body).returning(); }'
      }
    },
    {
      id: 'kysely-execute', expected: true,
      files: {
        'src/route.ts': "export function update(req, db) { void db.updateTable('users').set(req.body).where('id', '=', req.params.id).execute(); }"
      }
    },
    {
      id: 'network-request-body', expected: true,
      files: {
        'src/route.ts': "export async function relay(req) { await fetch('https://api.example.test/ingest', { method: 'POST', body: JSON.stringify(req.body) }); }"
      }
    },
    {
      id: 'configured-domain-effect', expected: true,
      config: { effects: [{ callee: 'ledger.persist', kind: 'database-write', label: 'ledger-persist' }] },
      files: { 'src/route.ts': 'export function save(req, ledger) { ledger.persist(req.body); }' }
    },
    {
      id: 'dynamic-sql-query', expected: true,
      files: { 'src/route.ts': 'export function query(req, db) { db.query(req.body); }' }
    },
    {
      id: 'prisma-model-mutation', expected: true,
      files: { 'src/route.ts': 'export function update(req, prisma) { prisma.user.update({ where: { id: req.params.id }, data: req.body }); }' }
    },
    {
      id: 'comment-string-only', expected: false,
      files: { 'src/route.ts': "export function safe(db) { // req.body reaches db.users.insert\n const note = 'req.body'; return JSON.parse(note); }" }
    },
    {
      id: 'generic-array-insert', expected: false,
      files: { 'src/route.ts': 'export function append(req, array) { array.insert(req.body); }' }
    },
    {
      id: 'generic-object-values', expected: false,
      files: { 'src/route.ts': 'export function copy(req, record) { record.values(req.body); }' }
    },
    {
      id: 'unexecuted-query-builder', expected: false,
      files: { 'src/route.ts': "export function prepare(req, db) { return db.updateTable('users').set(req.body); }" }
    },
    {
      id: 'supabase-builder-not-awaited', expected: false,
      files: { 'src/route.ts': "export function prepare(req, supabase) { return supabase.from('users').update(req.body); }" }
    },
    {
      id: 'read-only-select', expected: false,
      files: { 'src/route.ts': "export function find(req, db) { db.query('SELECT * FROM users WHERE id = ?', [req.query.id]); }" }
    },
    {
      id: 'console-log-is-not-an-effect', expected: false,
      files: { 'src/route.ts': 'export function log(req) { console.log(req.body); }' }
    },
    {
      id: 'non-project-array-append', expected: false,
      files: { 'src/route.ts': 'export function collect(req, items) { items.push(req.body); }' }
    }
  ]
};
