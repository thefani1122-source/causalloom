/**
 * Language adapter registry. The TypeScript adapter is always available.
 * Tree-sitter adapters (Python, Rust) load lazily and only when their
 * optional dependencies are installed; otherwise they report why they are
 * unavailable instead of silently skipping files.
 */
import { assertAdapter } from './contract.mjs';
import { typescriptAdapter } from './typescript.mjs';

let syntacticAdapters = null;

async function loadSyntacticAdapters() {
  if (syntacticAdapters) return syntacticAdapters;
  syntacticAdapters = [];
  for (const [language, loader] of [
    ['python', () => import('./python.mjs')],
    ['rust', () => import('./rust.mjs')]
  ]) {
    try {
      const module = await loader();
      const adapter = assertAdapter(module.default);
      const availability = await adapter.available();
      syntacticAdapters.push({ language, adapter, availability });
    } catch (error) {
      syntacticAdapters.push({ language, adapter: null, availability: { ok: false, reason: error instanceof Error ? error.message : String(error) } });
    }
  }
  return syntacticAdapters;
}

/** @returns {Promise<{ byLanguage: Map<string, object>, report: object[] }>} */
export async function loadAdapters() {
  const byLanguage = new Map();
  const report = [];
  assertAdapter(typescriptAdapter);
  for (const language of typescriptAdapter.languages) byLanguage.set(language, typescriptAdapter);
  report.push(describeAdapter(typescriptAdapter, { ok: true }));
  for (const { language, adapter, availability } of await loadSyntacticAdapters()) {
    if (adapter && availability.ok) byLanguage.set(language, adapter);
    report.push(adapter ? describeAdapter(adapter, availability) : { id: `${language}-adapter`, languages: [language], available: false, reason: availability.reason });
  }
  return { byLanguage, report };
}

export function describeAdapter(adapter, availability) {
  return {
    id: adapter.id, version: adapter.version, languages: adapter.languages,
    available: availability.ok, ...(availability.reason ? { reason: availability.reason } : {}),
    capabilities: adapter.capabilities, limitations: adapter.limitations ?? []
  };
}
