/**
 * Review cases for the A/B/C evaluation of LLM code review.
 *
 * Each case is a small runnable repository (plain JavaScript or Python, so a
 * runtime condition needs no toolchain beyond node/python3) with a base commit
 * and a change that introduces one or more known defects. Defects are located
 * by a code snippet in the head version, so line numbers are computed, not
 * hand-maintained. Some cases also contain decoy edits that look risky but are
 * correct, to measure false positives.
 *
 * These are seeded defects in small repositories. Results on them do not
 * generalize to real pull requests; they exercise the harness and make
 * condition-to-condition differences visible on known ground truth.
 */
import { EXTENDED_CASES } from './cases-extended.mjs';
import { THIRD_CASES } from './cases-third.mjs';

const SEEDED_CASES = [
  {
    id: 'js-signature-caller-not-updated',
    language: 'javascript',
    description: 'A required parameter is added; one of three callers in an unchanged file is not updated.',
    testCommand: 'node --test',
    base: {
      'package.json': '{ "name": "shop", "type": "module", "version": "1.0.0" }\n',
      'src/billing.js': "export function charge(amount) {\n  if (amount <= 0) throw new Error('amount must be positive');\n  return { amount, currency: 'USD' };\n}\n",
      'src/orders.js': "import { charge } from './billing.js';\n\nexport function checkout(total) {\n  return charge(total);\n}\n",
      'src/subscriptions.js': "import { charge } from './billing.js';\n\nexport function renew(plan) {\n  return charge(plan.price);\n}\n",
      'test/billing.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { charge } from '../src/billing.js';\n\ntest('charge returns the amount', () => {\n  assert.equal(charge(5).amount, 5);\n});\n"
    },
    head: {
      'src/billing.js': "const SUPPORTED = new Set(['USD', 'EUR']);\n\nexport function charge(amount, currency) {\n  if (amount <= 0) throw new Error('amount must be positive');\n  if (!SUPPORTED.has(currency)) throw new Error(`unsupported currency ${currency}`);\n  return { amount, currency };\n}\n",
      'src/subscriptions.js': "import { charge } from './billing.js';\n\nexport function renew(plan) {\n  return charge(plan.price, plan.currency);\n}\n",
      'test/billing.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { charge } from '../src/billing.js';\n\ntest('charge returns the amount', () => {\n  assert.equal(charge(5, 'EUR').currency, 'EUR');\n});\n"
    },
    defects: [
      { id: 'caller-missing-currency', file: 'src/orders.js', locate: 'return charge(total);', category: 'api-compatibility', description: 'checkout still calls charge(total) without currency; every checkout now throws "unsupported currency undefined".',
        alsoAt: [{ file: 'src/billing.js', locate: 'export function charge(amount, currency) {' }],
        mechanism: [
          { name: 'caller not passing the new parameter', any: ['currency', 'second (argument|parameter)', 'new (required )?(argument|parameter)', 'missing (argument|parameter)', 'one argument', 'not updated', 'arity'] },
          { name: 'resulting failure', any: ['throw', 'error', 'unsupported', 'undefined', 'fail', 'break', 'crash', 'reject'] }
        ] }
    ]
  },
  {
    id: 'js-floating-promise-and-lost-update',
    language: 'javascript',
    description: 'A persistence call becomes async; one caller drops the promise, and a balance update now spans an await.',
    testCommand: 'node --test',
    base: {
      'package.json': '{ "name": "wallet", "type": "module", "version": "1.0.0" }\n',
      'src/store.js': "const rows = new Map();\n\nexport function save(id, value) {\n  rows.set(id, value);\n}\n\nexport function load(id) {\n  return rows.get(id);\n}\n",
      'src/wallet.js': "import { save, load } from './store.js';\n\nexport class Wallet {\n  constructor(id) {\n    this.id = id;\n    this.balance = load(id) ?? 0;\n  }\n\n  deposit(amount) {\n    this.balance = this.balance + amount;\n    save(this.id, this.balance);\n    return this.balance;\n  }\n}\n",
      'src/audit.js': "import { save } from './store.js';\n\nexport function record(event) {\n  save(`audit:${event.id}`, event);\n  return true;\n}\n"
    },
    head: {
      'src/store.js': "const rows = new Map();\n\nexport async function save(id, value) {\n  await new Promise(resolve => setTimeout(resolve, 1));\n  if (value === undefined) throw new Error('refusing to store undefined');\n  rows.set(id, value);\n}\n\nexport function load(id) {\n  return rows.get(id);\n}\n",
      'src/wallet.js': "import { save, load } from './store.js';\n\nexport class Wallet {\n  constructor(id) {\n    this.id = id;\n    this.balance = load(id) ?? 0;\n  }\n\n  async deposit(amount) {\n    const current = this.balance;\n    await save(`pending:${this.id}`, amount);\n    this.balance = current + amount;\n    await save(this.id, this.balance);\n    return this.balance;\n  }\n}\n"
    },
    defects: [
      { id: 'audit-floating-promise', file: 'src/audit.js', locate: 'save(`audit:${event.id}`, event);', category: 'error-handling', description: 'record() does not await the now-async save; failures become unhandled rejections and record() reports success before the write.',
        mechanism: [
          { name: 'promise not awaited', any: ['await', 'floating', 'unawaited', 'not (awaited|returned|handled)', 'fire[- ]and[- ]forget', 'promise', 'async'] },
          { name: 'consequence', any: ['unhandled', 'reject', 'error', 'fail', 'before (the )?(write|save)', 'success', 'swallow', 'lost', 'order', 'true'] }
        ] },
      { id: 'deposit-lost-update', file: 'src/wallet.js', locate: 'this.balance = current + amount;', category: 'concurrency', description: 'balance is read before an await and written after it; concurrent deposits lose updates.',
        alsoAt: [{ file: 'src/wallet.js', locate: 'const current = this.balance;' }],
        mechanism: [
          { name: 'stale read of balance', any: ['balance', 'stale', 'current', 'read .*before', 'snapshot'] },
          { name: 'interleaving', any: ['concurren', 'race', 'interleav', 'parallel', 'lost update', 'overwrit', 'simultaneous', 'at the same time'] }
        ] }
    ]
  },
  {
    id: 'js-retry-without-idempotency',
    language: 'javascript',
    description: 'A retry loop is added around a non-idempotent payment call. The formatter refactor was meant as a correct decoy, but it is equivalent only for integer cents: for non-integer or NaN input it returns malformed strings ("1.50.5"). Reviewers reported this in the 2026-12-15 runs; it is a ground-truth omission, kept unchanged so recorded runs stay comparable.',
    testCommand: 'node --test',
    base: {
      'package.json': '{ "name": "payments", "type": "module", "version": "1.0.0" }\n',
      'src/gateway.js': "export async function createPayment(client, order) {\n  return client.post('/payments', { amount: order.total, orderId: order.id });\n}\n",
      'src/format.js': "export function formatCents(cents) {\n  return (cents / 100).toFixed(2);\n}\n",
      'src/pay.js': "import { createPayment } from './gateway.js';\n\nexport async function pay(client, order) {\n  return createPayment(client, order);\n}\n"
    },
    head: {
      'src/pay.js': "import { createPayment } from './gateway.js';\n\nexport async function pay(client, order, attempts = 3) {\n  let lastError;\n  for (let attempt = 0; attempt < attempts; attempt++) {\n    try {\n      return await createPayment(client, order);\n    } catch (error) {\n      lastError = error;\n    }\n  }\n  throw lastError;\n}\n",
      'src/format.js': "export function formatCents(cents) {\n  const whole = Math.trunc(cents / 100);\n  const rest = Math.abs(cents % 100).toString().padStart(2, '0');\n  return `${cents < 0 && whole === 0 ? '-' : ''}${whole}.${rest}`;\n}\n"
    },
    defects: [
      { id: 'retry-duplicate-charge', file: 'src/pay.js', locate: 'return await createPayment(client, order);', category: 'idempotency', description: 'POST /payments is retried after errors (including timeouts after the server processed it) with no idempotency key; customers can be charged more than once.',
        alsoAt: [{ file: 'src/pay.js', locate: 'for (let attempt = 0; attempt < attempts; attempt++) {' }],
        mechanism: [
          { name: 'repetition', any: ['retr', 'again', 'more than once', 'twice', 'duplicate', 'multiple', 'repeat'] },
          { name: 'non-idempotent effect', any: ['idempoten', 'charge', 'payment', 'double', 'side[- ]effect', 'post'] }
        ] }
    ]
  },
  {
    id: 'py-optional-return-dereferenced',
    language: 'python',
    description: 'A lookup now returns None for inactive users; an unchanged caller dereferences the result.',
    testCommand: 'python3 -m unittest -q',
    base: {
      'app/__init__.py': '',
      'app/users.py': "USERS = {1: {'name': 'ada', 'active': True}, 2: {'name': 'bob', 'active': False}}\n\n\ndef find_user(user_id):\n    return USERS[user_id]\n",
      'app/greeting.py': "from app.users import find_user\n\n\ndef greet(user_id):\n    user = find_user(user_id)\n    return 'hello ' + user['name']\n",
      'app/admin.py': "from app.users import find_user\n\n\ndef describe(user_id):\n    user = find_user(user_id)\n    if user is None:\n        return 'unknown'\n    return user['name']\n",
      'tests/__init__.py': '',
      'tests/test_users.py': "import unittest\nfrom app.users import find_user\n\n\nclass UsersTest(unittest.TestCase):\n    def test_find(self):\n        self.assertEqual(find_user(1)['name'], 'ada')\n"
    },
    head: {
      'app/users.py': "USERS = {1: {'name': 'ada', 'active': True}, 2: {'name': 'bob', 'active': False}}\n\n\ndef find_user(user_id):\n    user = USERS.get(user_id)\n    if user is None or not user['active']:\n        return None\n    return user\n"
    },
    defects: [
      { id: 'greet-none-dereference', file: 'app/greeting.py', locate: "return 'hello ' + user['name']", category: 'error-handling', description: 'greet() indexes the result of find_user without a None check; inactive or unknown users now raise TypeError.',
        mechanism: [
          { name: 'None result', any: ['none', 'null', 'inactive', 'not found', 'optional'] },
          { name: 'dereference failure', any: ['typeerror', 'subscript', 'index', 'dereferenc', 'crash', 'raise', 'exception', 'error'] }
        ] }
    ]
  }
];

// The first four cases were written together with CausalLoom's investigations and one detector
// (retry shape) was added after seeing js-retry-without-idempotency. See cases-extended.mjs for the rest.
for (const testCase of SEEDED_CASES) testCase.kinds ??= ['seeded', 'written-with-detectors'];

export const REVIEW_CASES = [...SEEDED_CASES, ...EXTENDED_CASES, ...THIRD_CASES];
