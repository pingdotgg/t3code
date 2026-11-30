// One ideograph or syllable block already reads as a compact mark; two look bulky.
const SINGLE_GLYPH_SCRIPT = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;

// A Brahmic virama or Khmer coeng joins the next consonant of its own script into one conjunct (क्ष, ক্ষ, ខ្ម).
const CONJUNCT =
  "\u094D\u200D?[\u0915-\u0939\u0958-\u095F\u0978-\u097F]|\u09CD\u200D?[\u0995-\u09B9\u09DC-\u09DF\u09F0\u09F1]|\u0A4D\u200D?[\u0A15-\u0A39\u0A59-\u0A5E]|\u0ACD\u200D?[\u0A95-\u0AB9\u0AF9]|\u0B4D\u200D?[\u0B15-\u0B39\u0B5C-\u0B5F\u0B71]|\u0C4D\u200D?[\u0C15-\u0C39\u0C58-\u0C5A\u0C5D]|\u0CCD\u200D?[\u0C95-\u0CB9\u0CDD\u0CDE]|\u17D2[\u1780-\u17A2]";
// Conjoining jamo that NFKC cannot precompose (old Hangul) still form one block. Only a
// consonant + vowel (+ final) counts: NFKC also turns ㅋㅋ or ㅠㅠ into runs of jamo.
const L = "\u1100-\u115F\uA960-\uA97C";
const V = "\u1160-\u11A7\uD7B0-\uD7C6";
const T = "\u11A8-\u11FF\uD7CB-\uD7FB";
const LV = Array.from({ length: 399 }, (_, i) => String.fromCharCode(0xac00 + i * 28)).join("");
export const HANGUL_BLOCK = new RegExp(
  `[${L}][${V}][${V}]?[${T}]?|[${LV}][${V}]?[${T}]?|[가-힣][${T}]?`,
  "gu",
);
const GLYPH = new RegExp(`(?:${HANGUL_BLOCK.source}|\\P{M})(?:${CONJUNCT}|\\p{M})*`, "gu");
const WORD = new RegExp(
  `[\\p{L}\\p{N}](?:(?=${CONJUNCT})\\p{M}\u200D|[\\p{L}\\p{N}\\p{M}])*`,
  "gu",
);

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
  // A lone Khmer stacked cluster (ថ្មី) already holds two consonants; repeating it would double the name.
  if (words.length === 1 && glyphs.length === 1 && first.includes("\u17D2")) return first;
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
