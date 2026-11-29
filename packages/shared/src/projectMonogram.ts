// One ideograph or syllable block already reads as a compact mark; two look bulky.
const SINGLE_GLYPH_SCRIPT = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;

// Keep Bengali and Devanagari viramas with the consonants they join, including explicit ZWJ.
const CONJUNCT_TAIL =
  /\u094D\u200D?[\u0915-\u0939\u0958-\u095F\u0978-\u097F]|\u09CD\u200D?[\u0995-\u09A8\u09AA-\u09B0\u09B2\u09B6-\u09B9\u09DC-\u09DD\u09DF\u09F0-\u09F1]/u;
const WORD = new RegExp(`[\\p{L}\\p{N}](?:${CONJUNCT_TAIL.source}|[\\p{L}\\p{N}\\p{M}])*`, "gu");
const GLYPH = new RegExp(`\\P{M}(?:${CONJUNCT_TAIL.source}|\\p{M})*`, "gu");

function splitGlyphs(value: string) {
  return value.match(GLYPH) ?? [];
}

export function projectMonogram(projectName: string): string {
  const words = projectName.normalize("NFKC").trim().match(WORD) ?? [];
  const firstWord = words[0];
  if (!firstWord) return "PR";

  const glyphs = splitGlyphs(firstWord);
  const first = glyphs[0] ?? "P";
  if (SINGLE_GLYPH_SCRIPT.test(first)) return first;
  const second =
    glyphs.slice(1).find((glyph) => /\p{N}/u.test(glyph)) ??
    (words.length > 1 ? splitGlyphs(words.at(-1) ?? "")[0] : glyphs.at(-1)) ??
    first;
  return `${upperInitial(first)}${upperInitial(second)}`;
}

// Some letters uppercase to several (ß → SS); keep one per slot so neither initial is lost.
function upperInitial(glyph: string) {
  return splitGlyphs(glyph.toUpperCase())[0] ?? glyph;
}
