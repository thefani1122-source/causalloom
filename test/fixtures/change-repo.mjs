/** A small TypeScript repository with a baseline on `main` and a feature commit on `feature`. */
import { mkdtemp, mkdir, writeFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export async function write(root, files) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
}

export const baseline = {
  'package.json': JSON.stringify({ name: 'shop', version: '1.0.0', main: 'src/index.ts', dependencies: { zod: '^3.0.0' } }, null, 2),
  'src/index.ts': "export { charge, refund } from './billing';\nexport { formatAmount } from './format';\n",
  'src/billing.ts': [
    "import { formatAmount } from './format';",
    'export function charge(amount: number): string {',
    '  return formatAmount(amount);',
    '}',
    'export function refund(amount: number): string {',
    '  return formatAmount(-amount);',
    '}',
    'export function legacyFee(): number { return 1; }'
  ].join('\n'),
  'src/format.ts': 'export function formatAmount(value: number): string {\n  return value.toFixed(2);\n}\n',
  'src/orders.ts': "import { charge } from './billing';\nimport { legacyFee } from './billing';\nexport function checkout(total: number) { return charge(total) + legacyFee(); }\n",
  'src/util/strings.ts': 'export function pad(value: string) { return value.padStart(4); }\n',
  'test/billing.test.ts': "import { charge } from '../src/billing';\ntest('charge', () => { expect(charge(1)).toBe('1.00'); });\n"
};

export async function repoWithChange() {
  const root = await mkdtemp(path.join(tmpdir(), 'causalloom-change-'));
  await write(root, baseline);
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.invalid']);
  git(root, ['config', 'user.name', 'CausalLoom test']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'baseline']);
  git(root, ['checkout', '-qb', 'feature']);
  await write(root, {
    // Interface change: new required parameter.
    'src/billing.ts': [
      "import { formatAmount } from './format';",
      'export function charge(amount: number, currency: string): string {',
      '  return `${formatAmount(amount)} ${currency}`;',
      '}',
      'export function refund(amount: number): string {',
      '  return formatAmount(-amount);   ',
      '}'
    ].join('\n'),
    // Body-only change.
    'src/format.ts': 'export function formatAmount(value: number): string {\n  return value.toFixed(3);\n}\n',
    'package.json': JSON.stringify({ name: 'shop', version: '1.1.0', main: 'src/index.ts', dependencies: { zod: '^3.2.0', stripe: '^14.0.0' } }, null, 2),
    'src/new-feature.ts': "import { charge } from './billing';\nexport function upsell() { return charge(5, 'EUR'); }\n"
  });
  await rename(path.join(root, 'src/util/strings.ts'), path.join(root, 'src/strings.ts'));
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'feature']);
  // main moves on after the branch point; a merge-base comparison must not report this file.
  git(root, ['checkout', '-q', 'main']);
  await write(root, { 'docs/NOTES.md': 'Unrelated change on main.\n' });
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'main moves on']);
  git(root, ['checkout', '-q', 'feature']);
  return root;
}

