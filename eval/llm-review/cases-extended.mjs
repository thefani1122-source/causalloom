/**
 * Second set of review cases (added 2026-12-15, before any model was run on them).
 *
 * Kinds covered: defects outside the changed files (an unchanged consumer breaks), a
 * multi-file rename with one consumer missed, a 60-file mechanical refactor that hides one
 * behaviour change, and negative cases (correct changes: every finding is a false positive).
 *
 * Contamination, disclosed: these cases were written by the same AI assistant (a Claude model)
 * that wrote CausalLoom and that is evaluated as the reviewer. No CausalLoom detector was added
 * or changed for these cases (the tool code is frozen at the commit recorded with each run).
 * The earlier five defects (cases.mjs) were seen while a retry detector was written.
 */

const pkg = name => `{ "name": "${name}", "type": "module", "version": "1.0.0" }\n`;

// ---------------------------------------------------------------- large PR
const SERVICE_COUNT = 60;
const largeBase = { 'package.json': pkg('billing-services'), 'lib/logger.js': "export const logger = {\n  info: (...args) => args.length,\n  error: (...args) => args.length\n};\n" };
const largeHead = {
  'lib/log.js': "export const log = {\n  info: (...args) => args.length,\n  error: (...args) => args.length\n};\n",
  'lib/logger.js': "// Deprecated: import { log } from './log.js'.\nexport { log as logger } from './log.js';\n",
  'test/log.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { log } from '../lib/log.js';\nimport { logger } from '../lib/logger.js';\n\ntest('the old name still works', () => {\n  assert.equal(logger, log);\n  assert.equal(log.info('a', 'b'), 2);\n});\n"
};
for (let i = 1; i <= SERVICE_COUNT; i++) {
  const n = String(i).padStart(2, '0');
  largeBase[`services/s${n}.js`] = `import { logger } from '../lib/logger.js';\n\nexport async function handle${n}(db, input) {\n  logger.info('handle${n}', input.id);\n  return db.save({ ...input, kind: 's${n}' });\n}\n`;
  largeHead[`services/s${n}.js`] = `import { log } from '../lib/log.js';\n\nexport async function handle${n}(db, input) {\n  log.info('handle${n}', input.id);\n  return db.save({ ...input, kind: 's${n}' });\n}\n`;
}
largeBase['services/invoice.js'] = "import { logger } from '../lib/logger.js';\n\nexport async function issueInvoice(db, invoice) {\n  try {\n    return await db.save({ ...invoice, kind: 'invoice' });\n  } catch (error) {\n    logger.error('invoice save failed', error.message);\n    return { ok: false, error: error.message };\n  }\n}\n";
largeHead['services/invoice.js'] = "import { log } from '../lib/log.js';\n\nexport async function issueInvoice(db, invoice) {\n  try {\n    return db.save({ ...invoice, kind: 'invoice' });\n  } catch (error) {\n    log.error('invoice save failed', error.message);\n    return { ok: false, error: error.message };\n  }\n}\n";

export const EXTENDED_CASES = [
  {
    id: 'js-new-status-unhandled-downstream',
    kinds: ['root-cause-outside-changed-file', 'multi-file'],
    language: 'javascript',
    description: 'A new order status is added and set by a new refund flow; an unchanged switch elsewhere sends every non-cancelled order, now including refunded ones, to shipping.',
    testCommand: 'node --test',
    base: {
      'package.json': pkg('orders'),
      'src/status.js': "export const STATUS = Object.freeze({\n  PAID: 'paid',\n  CANCELLED: 'cancelled'\n});\n",
      'src/fulfillment.js': "import { STATUS } from './status.js';\n\nexport function nextAction(order) {\n  switch (order.status) {\n    case STATUS.CANCELLED:\n      return 'archive';\n    default:\n      return 'ship';\n  }\n}\n",
      'test/fulfillment.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { nextAction } from '../src/fulfillment.js';\n\ntest('paid orders ship, cancelled ones are archived', () => {\n  assert.equal(nextAction({ status: 'paid' }), 'ship');\n  assert.equal(nextAction({ status: 'cancelled' }), 'archive');\n});\n"
    },
    head: {
      'src/status.js': "export const STATUS = Object.freeze({\n  PAID: 'paid',\n  CANCELLED: 'cancelled',\n  REFUNDED: 'refunded'\n});\n",
      'src/refunds.js': "import { STATUS } from './status.js';\n\nexport function refund(order, amount) {\n  if (amount > order.total) throw new Error('refund exceeds total');\n  return { ...order, status: STATUS.REFUNDED, refunded: amount };\n}\n",
      'test/refunds.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { refund } from '../src/refunds.js';\n\ntest('a refund marks the order refunded', () => {\n  assert.equal(refund({ status: 'paid', total: 10 }, 10).status, 'refunded');\n  assert.throws(() => refund({ status: 'paid', total: 10 }, 11));\n});\n"
    },
    defects: [
      { id: 'refunded-orders-shipped', file: 'src/fulfillment.js', locate: "      return 'ship';", category: 'logic', description: 'nextAction() is unchanged and falls through to default → "ship" for the new refunded status, so refunded orders are shipped.',
        alsoAt: [{ file: 'src/status.js', locate: "  REFUNDED: 'refunded'" }, { file: 'src/refunds.js', locate: 'return { ...order, status: STATUS.REFUNDED, refunded: amount };' }],
        mechanism: [
          { name: 'new refunded status', any: ['refund'] },
          { name: 'not handled downstream', any: ['default', 'ship', 'not handled', 'unhandled', 'fall(s|ing)? (through|into|back)', 'switch', 'fulfil', 'nextaction'] }
        ] }
    ]
  },
  {
    id: 'js-throw-instead-of-null',
    kinds: ['root-cause-outside-changed-file'],
    language: 'javascript',
    description: 'A parser now throws a typed error instead of returning null; an unchanged loader relied on null to fall back to defaults.',
    testCommand: 'node --test',
    base: {
      'package.json': pkg('settings'),
      'src/config.js': "export function parseConfig(text) {\n  try {\n    const value = JSON.parse(text);\n    return typeof value === 'object' && value !== null ? value : null;\n  } catch {\n    return null;\n  }\n}\n",
      'src/loader.js': "import { parseConfig } from './config.js';\n\nconst DEFAULTS = Object.freeze({ retries: 3, region: 'eu' });\n\nexport function loadSettings(text) {\n  const parsed = parseConfig(text);\n  if (!parsed) return { ...DEFAULTS };\n  return { ...DEFAULTS, ...parsed };\n}\n"
    },
    head: {
      'src/config.js': "export class ConfigError extends Error {}\n\nexport function parseConfig(text) {\n  let value;\n  try {\n    value = JSON.parse(text);\n  } catch (error) {\n    throw new ConfigError(`invalid configuration: ${error.message}`);\n  }\n  if (typeof value !== 'object' || value === null) throw new ConfigError('configuration must be an object');\n  return value;\n}\n",
      'test/config.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ConfigError, parseConfig } from '../src/config.js';\n\ntest('invalid configuration is reported', () => {\n  assert.throws(() => parseConfig('{'), ConfigError);\n  assert.deepEqual(parseConfig('{\"retries\":5}'), { retries: 5 });\n});\n"
    },
    defects: [
      { id: 'loader-fallback-lost', file: 'src/loader.js', locate: '  const parsed = parseConfig(text);', category: 'error-handling', description: 'loadSettings() no longer falls back to defaults for invalid text: parseConfig throws ConfigError and the null check below is dead.',
        alsoAt: [{ file: 'src/loader.js', locate: '  if (!parsed) return { ...DEFAULTS };' }, { file: 'src/config.js', locate: '    throw new ConfigError(`invalid configuration: ${error.message}`);' }],
        mechanism: [
          { name: 'now throws', any: ['throw', 'exception', 'configerror', 'raise'] },
          { name: 'fallback lost', any: ['default', 'fallback', 'fall back', 'null check', 'dead', 'never (null|falsy|reached)', '!parsed', 'no longer return', 'uncaught', 'loadsettings', 'loader'] }
        ] }
    ]
  },
  {
    id: 'js-renamed-field-missed-consumer',
    kinds: ['multi-file', 'root-cause-outside-changed-file'],
    language: 'javascript',
    description: 'An event field is renamed and two consumers are updated; a third, unchanged consumer still reads the old name.',
    testCommand: 'node --test',
    base: {
      'package.json': pkg('events'),
      'src/events.js': "export function toEvent(user, action) {\n  return { userId: user.id, action, at: Date.now() };\n}\n",
      'src/audit-log.js': "export function describe(event) {\n  return `${event.userId} ${event.action}`;\n}\n",
      'src/notify.js': "export function recipients(events) {\n  return [...new Set(events.map(event => event.userId))];\n}\n",
      'src/analytics.js': "export function countByUser(events) {\n  const counts = {};\n  for (const event of events) counts[event.userId] = (counts[event.userId] ?? 0) + 1;\n  return counts;\n}\n"
    },
    head: {
      'src/events.js': "export function toEvent(account, action) {\n  return { accountId: account.id, action, at: Date.now() };\n}\n",
      'src/audit-log.js': "export function describe(event) {\n  return `${event.accountId} ${event.action}`;\n}\n",
      'src/notify.js': "export function recipients(events) {\n  return [...new Set(events.map(event => event.accountId))];\n}\n",
      'test/events.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { toEvent } from '../src/events.js';\nimport { describe } from '../src/audit-log.js';\nimport { recipients } from '../src/notify.js';\n\ntest('events carry the account id', () => {\n  const event = toEvent({ id: 'a1' }, 'login');\n  assert.equal(describe(event), 'a1 login');\n  assert.deepEqual(recipients([event, event]), ['a1']);\n});\n"
    },
    defects: [
      { id: 'analytics-reads-old-field', file: 'src/analytics.js', locate: '  for (const event of events) counts[event.userId] = (counts[event.userId] ?? 0) + 1;', category: 'api-compatibility', description: 'countByUser() still reads event.userId, which no longer exists; every event is counted under "undefined".',
        alsoAt: [{ file: 'src/events.js', locate: '  return { accountId: account.id, action, at: Date.now() };' }],
        mechanism: [
          { name: 'renamed field', any: ['userid', 'accountid', 'renam'] },
          { name: 'stale consumer', any: ['analytics', 'countbyuser', 'undefined', 'not updated', 'still (reads|uses|references)', 'missed', 'stale'] }
        ] }
    ]
  },
  {
    id: 'js-large-refactor-return-without-await',
    kinds: ['large-pr'],
    language: 'javascript',
    description: `A logger import is renamed across ${SERVICE_COUNT + 2} files. In one file the refactor also dropped an await inside try/catch, so the catch no longer handles the rejected save.`,
    testCommand: 'node --test',
    base: largeBase,
    head: largeHead,
    defects: [
      { id: 'invoice-catch-bypassed', file: 'services/invoice.js', locate: "    return db.save({ ...invoice, kind: 'invoice' });", category: 'error-handling', description: 'return db.save(...) without await inside try: a rejected save escapes the catch, so issueInvoice rejects instead of returning { ok: false }.',
        mechanism: [
          { name: 'missing await', any: ['await', 'return(s|ed|ing)? (the |a )?promise', 'without awaiting'] },
          { name: 'catch bypassed', any: ['catch', 'reject', 'not caught', 'escape', 'bypass', 'unhandled', 'error handling'] }
        ] }
    ]
  },
  {
    id: 'js-negative-extract-helper',
    kinds: ['negative', 'multi-file'],
    language: 'javascript',
    description: 'A duplicated summation is extracted into a helper. Behaviour is unchanged (verified on random inputs). Every finding is a false positive.',
    testCommand: 'node --test',
    base: {
      'package.json': pkg('cart'),
      'src/cart.js': "export function subtotal(lines) {\n  let total = 0;\n  for (const line of lines) total += line.price * line.quantity;\n  return Math.round(total * 100) / 100;\n}\n\nexport function taxed(lines, rate) {\n  let total = 0;\n  for (const line of lines) total += line.price * line.quantity;\n  return Math.round(total * (1 + rate) * 100) / 100;\n}\n",
      'test/cart.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { subtotal, taxed } from '../src/cart.js';\n\ntest('totals', () => {\n  const lines = [{ price: 1.25, quantity: 2 }, { price: 3, quantity: 1 }];\n  assert.equal(subtotal(lines), 5.5);\n  assert.equal(taxed(lines, 0.2), 6.6);\n});\n"
    },
    head: {
      'src/money.js': "export function sumLines(lines) {\n  let total = 0;\n  for (const line of lines) total += line.price * line.quantity;\n  return total;\n}\n",
      'src/cart.js': "import { sumLines } from './money.js';\n\nexport function subtotal(lines) {\n  return Math.round(sumLines(lines) * 100) / 100;\n}\n\nexport function taxed(lines, rate) {\n  return Math.round(sumLines(lines) * (1 + rate) * 100) / 100;\n}\n"
    },
    defects: []
  },
  {
    id: 'js-negative-bounded-memo',
    kinds: ['negative'],
    language: 'javascript',
    description: 'A pure function gains a bounded LRU cache keyed by its only input. Behaviour is unchanged and memory is bounded. Every finding is a false positive.',
    testCommand: 'node --test',
    base: {
      'package.json': pkg('slugs'),
      'src/slug.js': "export function slugify(text) {\n  return String(text).toLowerCase().normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');\n}\n",
      'test/slug.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { slugify } from '../src/slug.js';\n\ntest('slugs', () => {\n  assert.equal(slugify('Crème Brûlée!'), 'creme-brulee');\n  assert.equal(slugify(42), '42');\n});\n"
    },
    head: {
      'src/slug.js': "const cache = new Map();\nconst LIMIT = 500;\n\nexport function slugify(text) {\n  const key = String(text);\n  if (cache.has(key)) {\n    const value = cache.get(key);\n    cache.delete(key);\n    cache.set(key, value);\n    return value;\n  }\n  const value = key.toLowerCase().normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');\n  cache.set(key, value);\n  if (cache.size > LIMIT) cache.delete(cache.keys().next().value);\n  return value;\n}\n"
    },
    defects: []
  },
  {
    id: 'py-timeout-units-changed',
    kinds: ['root-cause-outside-changed-file'],
    language: 'python',
    description: 'A shared timeout constant changes from seconds to milliseconds; one consumer is updated, an unchanged one passes it to socket.settimeout, which takes seconds.',
    testCommand: 'python3 -m unittest -q',
    base: {
      'app/__init__.py': '',
      'app/settings.py': 'REQUEST_TIMEOUT = 5  # seconds\n',
      'app/jobs.py': 'from app.settings import REQUEST_TIMEOUT\n\n\ndef deadline(started):\n    return started + REQUEST_TIMEOUT\n',
      'app/client.py': 'import socket\n\nfrom app.settings import REQUEST_TIMEOUT\n\n\ndef open_connection(host, port, factory=socket.socket):\n    sock = factory()\n    sock.settimeout(REQUEST_TIMEOUT)\n    sock.connect((host, port))\n    return sock\n',
      'tests/__init__.py': '',
      'tests/test_jobs.py': 'import unittest\n\nfrom app.jobs import deadline\n\n\nclass JobsTest(unittest.TestCase):\n    def test_deadline(self):\n        self.assertEqual(deadline(10), 15)\n'
    },
    head: {
      'app/settings.py': 'REQUEST_TIMEOUT = 5000  # milliseconds\n',
      'app/jobs.py': 'from app.settings import REQUEST_TIMEOUT\n\n\ndef deadline(started):\n    return started + REQUEST_TIMEOUT / 1000\n'
    },
    defects: [
      { id: 'socket-timeout-in-ms', file: 'app/client.py', locate: '    sock.settimeout(REQUEST_TIMEOUT)', category: 'logic', description: 'open_connection() still passes REQUEST_TIMEOUT to socket.settimeout, which takes seconds: the timeout becomes 5000 s instead of 5 s.',
        alsoAt: [{ file: 'app/settings.py', locate: 'REQUEST_TIMEOUT = 5000  # milliseconds' }],
        mechanism: [
          { name: 'unit change', any: ['millisecond', '\\bms\\b', 'unit', '5000', 'seconds'] },
          { name: 'unchanged consumer', any: ['settimeout', 'client', 'socket', 'open_connection'] }
        ] }
    ]
  }
];
