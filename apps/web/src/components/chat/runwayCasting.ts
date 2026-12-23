// The same slug keeps its portrait when search, favorites or provider order changes.
// Slots 0–5 are signature costumes, 6–23 are the three alternate collections.
const editions = new Map<string, number>([
  ["gpt-6.3-astra", 0],
  ["gpt-6.2-astra", 12],
  ["gpt-6-astra", 21],
  ["gpt-6.2-sol", 9],
  ["gpt-6.1-sol", 13],
  ["gpt-6-sol", 23],
  ["gpt-5.6-sol", 18],
  ["gpt-6.1-terra", 8],
  ["gpt-5.6-terra", 15],
  ["gpt-6-luna", 16],
  ["gpt-5.6-luna", 7],
  ["gpt-5.5", 20],
  ["gpt-5.4-mini", 10],
  ["gpt-5.3-codex-spark", 17],
  ["gpt-daybreak-red-latest", 11],
  ["gpt-daybreak-blue-latest", 19],
  ["claude-opus-5-6", 1],
  ["claude-sonnet-5-6", 14],
  ["claude-haiku-5-5", 22],
  ["claude-fable-5-2", 6],
  ["claude-fable-5-1", 20],
  ["claude-fable-5", 10],
  ["claude-opus-5-5", 13],
  ["claude-sonnet-5-5", 8],
]);

function signature(slug: string) {
  const name = slug.toLowerCase().split("/").at(-1) ?? slug;
  const exact = editions.get(name.startsWith("claude-") ? name.replaceAll(".", "-") : name);
  if (exact !== undefined) return exact;
  if (/llama|muse-spark/.test(name)) return 24;
  if (/gemini/.test(name)) return 2;
  if (/deepseek/.test(name)) return 3;
  if (/mistral|codestral|devstral/.test(name)) return 4;
  if (/grok/.test(name)) return 5;
  if (/^claude-/.test(name)) return 1;
  return undefined;
}

export function remixLook(slug: string, slot: number) {
  return signature(slug) !== slot;
}

export function runwaySlot(slug: string) {
  const fixed = signature(slug);
  if (fixed !== undefined) return fixed;
  const name = slug.toLowerCase();
  let hash = 0;
  for (const char of name) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return 6 + (hash % 18);
}

// Assign before filtering so a search or favorite toggle never swaps a portrait.
export function castCatalog(groups: Iterable<readonly { slug: string }[]>) {
  const names = new Set<string>();
  for (const group of groups) for (const model of group) names.add(model.slug);
  const cast = new Map<string, number>();
  const used = new Set<number>();
  const sorted = [...names]
    .sort()
    .sort((a, b) => Number(signature(a) === undefined) - Number(signature(b) === undefined));
  for (const slug of sorted) {
    const slot = runwaySlot(slug);
    if (slot === 24 || !used.has(slot)) {
      used.add(slot);
      cast.set(slug, slot);
    }
  }
  for (const slug of sorted) {
    if (cast.has(slug)) continue;
    const preferred = runwaySlot(slug);
    let slot = preferred;
    // Keep provider-specific costumes exclusive. Reuse alternates only once full.
    for (let i = 0; i < 18; i++) {
      const candidate = 6 + ((preferred + i) % 18);
      if (!used.has(candidate)) {
        slot = candidate;
        break;
      }
    }
    used.add(slot);
    cast.set(slug, slot);
  }
  return cast;
}

export interface RunwayEffects {
  effort?: number | undefined;
  fast?: boolean;
  ultra?: boolean;
  cyber?: "red" | "blue" | undefined;
  full?: boolean;
}
