const PERSON_TONE_COUNT = 6;

/** The neutral tone, so a missing name never borrows a colour that belongs to a person. */
const NEUTRAL_TONE_INDEX = PERSON_TONE_COUNT - 1;

const firstCharacter = (word: string) => Array.from(word)[0] ?? "";

/** First letters of the first and last word; a single word gives one letter. */
export function personInitials(name: string | null): string {
  const words = (name ?? "").split(/\s+/).filter((word) => word.length > 0);
  const first = words[0];
  if (first === undefined) return "?";
  const last = words.length > 1 ? words[words.length - 1] : undefined;
  return (firstCharacter(first) + (last === undefined ? "" : firstCharacter(last))).toUpperCase();
}

/** FNV-1a over the UTF-8 bytes of the normalised name, so a person keeps their tone everywhere. */
export function personToneIndex(name: string | null): number {
  const normalised = (name ?? "").trim().toLowerCase();
  if (normalised.length === 0) return NEUTRAL_TONE_INDEX;
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(normalised)) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return hash % PERSON_TONE_COUNT;
}
