/**
 * Everything a renderer reads from a program goes through here. Props arrive from model text, and
 * a streamed program hands over half-built values, so nothing is trusted to match its schema.
 */

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Format and control characters draw nothing or reorder what is around them (bidi overrides,
// zero-width and tag characters), so a label can read differently from what it says. The tag block
// is largely unassigned, so \p{Cf} does not cover it. Line breaks and tabs stay.
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}\u{E0000}-\u{E007F}]/gu;

export const stripInvisible = (text: string): string =>
  text.replace(INVISIBLE_CHARACTERS, (char) => (char === "\n" || char === "\t" ? char : ""));

export function asText(value: unknown): string {
  if (typeof value === "string") return stripInvisible(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

export const asOptionalText = (value: unknown): string | undefined => {
  const text = asText(value);
  return text.length > 0 ? text : undefined;
};

export const asTexts = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.map(asText) : [];

export function asOneOf<const Allowed extends ReadonlyArray<string>>(
  value: unknown,
  allowed: Allowed,
): Allowed[number] | undefined {
  return allowed.find((candidate) => candidate === value);
}

interface OpenUiElement {
  readonly typeName: string;
  readonly props: Record<string, unknown>;
}

const isElement = (value: unknown): value is OpenUiElement =>
  isRecord(value) &&
  value.type === "element" &&
  typeof value.typeName === "string" &&
  isRecord(value.props);

/** The elements of one component type in a list prop; anything else in the list is dropped. */
export const elementsOf = (value: unknown, typeName: string): ReadonlyArray<OpenUiElement> =>
  Array.isArray(value)
    ? value.filter((item): item is OpenUiElement => isElement(item) && item.typeName === typeName)
    : [];

/** The first `max` entries, and how many were left out, so a program cannot draw unbounded rows. */
export function capList<T>(
  items: ReadonlyArray<T>,
  max: number,
): { readonly shown: ReadonlyArray<T>; readonly hidden: number } {
  return items.length > max
    ? { shown: items.slice(0, max), hidden: items.length - max }
    : { shown: items, hidden: 0 };
}
