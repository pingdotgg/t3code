// apps/web's <T> strings with markup compile to JSX catalog entries, such as
// `["Whoosh ", {"t":"span","i":1,"c":"(Default)"}]`, that no msg() can share a key with. web-effect
// writes such a string as an outer message with a variable where each element goes, plus one
// message per element's text; `scripts/i18n-seed-from-web.ts` fills them from apps/web's entry.

type CatalogValue = unknown;

export interface JsxSeedSlot {
  /** The element's `i` in apps/web's entry. */
  readonly element: number;
  /** The outer message's variable the element stands in for. */
  readonly variable: string;
  /** The web-effect message holding the element's text, and its English. */
  readonly key: string;
  readonly english: string;
}

export interface JsxSeed {
  /** apps/web's catalog key of the <T> entry. */
  readonly web: string;
  /** The web-effect message with the variables, and its English as the catalog stores it. */
  readonly key: string;
  readonly english: CatalogValue;
  readonly slots: ReadonlyArray<JsxSeedSlot>;
}

export const JSX_SEEDS: ReadonlyArray<JsxSeed> = [
  {
    // SnapShot settings' sound menu: <T>Whoosh <span className="text-muted-foreground">(Default)</span></T>
    web: "b8366d1d16d38d54",
    key: "f532ba89aa2610e9",
    english: ["Whoosh ", ["default"]],
    slots: [{ element: 1, variable: "default", key: "f50c478d3715f373", english: "(Default)" }],
  },
];

const isElement = (value: unknown): value is { readonly i: number; readonly c?: unknown } =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  "i" in value &&
  typeof value.i === "number";

/**
 * One locale's web-effect messages for `seed` from apps/web's JSX entry, or null when the entry
 * has a shape the seed doesn't describe (an unknown element, or markup inside an element).
 */
export function messagesFromJsx(
  seed: JsxSeed,
  entry: CatalogValue,
): Readonly<Record<string, CatalogValue>> | null {
  const parts = typeof entry === "string" ? [entry] : Array.isArray(entry) ? entry : null;
  if (parts === null) return null;
  const outer: Array<string | ReadonlyArray<string>> = [];
  const messages: Record<string, CatalogValue> = {};
  for (const part of parts) {
    if (typeof part === "string") {
      const last = outer.at(-1);
      if (typeof last === "string") outer[outer.length - 1] = last + part;
      else outer.push(part);
      continue;
    }
    if (!isElement(part)) return null;
    const slot = seed.slots.find((candidate) => candidate.element === part.i);
    if (slot === undefined || typeof part.c !== "string") return null;
    outer.push([slot.variable]);
    messages[slot.key] = part.c;
  }
  if (seed.slots.some((slot) => messages[slot.key] === undefined)) return null;
  messages[seed.key] = outer;
  return messages;
}
