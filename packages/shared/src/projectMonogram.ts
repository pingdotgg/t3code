// One ideograph or syllable block already reads as a compact mark; two look bulky.
const SINGLE_GLYPH_SCRIPT = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;
const TAI_THAM_CONSONANT = "[\u1A20-\u1A54]";
const TAI_THAM_EXTEND = "[\u1A56\u1A58-\u1A5E\u1A62\u1A65-\u1A6C\u1A73-\u1A7C\u1A7F\u200D]";
const TAI_THAM_CONJUNCT = `\u1A60${TAI_THAM_EXTEND}*${TAI_THAM_CONSONANT}`;
const TAI_THAM_STACK = `(${TAI_THAM_CONSONANT})(?:${TAI_THAM_EXTEND}*${TAI_THAM_CONJUNCT})+`;
const taiThamStack = new RegExp(TAI_THAM_STACK, "gu");

// A Brahmic virama or Khmer coeng joins the next consonant of its own script into one conjunct (क्ष, ক্ষ, ខ្ម, က္က, ᬓ᭄ᬱ, ꦏ꧀ꦱ).
// Malayalam virama + ZWJ spells a legacy chillu (ര്\u200D = ർ), not a conjunct, so it takes no optional ZWJ.
const INDIC_CONJUNCTS = [
  ["Devanagari", "\u094D\u200D?[\u0915-\u0939\u0958-\u095F\u0978-\u097F]"],
  ["Bengali", "\u09CD\u200D?[\u0995-\u09B9\u09DC-\u09DF\u09F0\u09F1]"],
  ["Gurmukhi", "\u0A4D\u200D?[\u0A15-\u0A39\u0A59-\u0A5E]"],
  ["Gujarati", "\u0ACD\u200D?[\u0A95-\u0AB9\u0AF9]"],
  ["Oriya", "\u0B4D\u200D?[\u0B15-\u0B39\u0B5C-\u0B5F\u0B71]"],
  ["Telugu", "\u0C4D\u200D?[\u0C15-\u0C39\u0C58-\u0C5A\u0C5D]"],
  ["Kannada", "\u0CCD\u200D?[\u0C95-\u0CB9\u0CDD\u0CDE]"],
  ["Malayalam", "\u0D4D[\u0D15-\u0D3A]"],
] as const;
const STACKED_CONJUNCT =
  "\u0DCA\u200D[\u0D9A-\u0DC6]|\u1039[\u1000-\u1021]|\u1B44[\u1B0B\u1B0C\u1B13-\u1B33\u1B45-\u1B4C]|\uA9C0[\uA989-\uA98B\uA98F-\uA9B2]";
const INDIC_CONJUNCT = INDIC_CONJUNCTS.map(([, pattern]) => pattern).join("|");
const CONJUNCT = `${INDIC_CONJUNCT}|\u17D2[\u1780-\u17A2]|${STACKED_CONJUNCT}`;
const LONE_INDIC_CONJUNCT = INDIC_CONJUNCTS.map(
  ([script, pattern]) => `^\\p{sc=${script}}\\p{M}*${pattern}`,
).join("|");
const LONE_STACK = new RegExp(
  `\u17D2|${STACKED_CONJUNCT}|${TAI_THAM_STACK}|${LONE_INDIC_CONJUNCT}`,
  "u",
);
const GLYPH = new RegExp(`${TAI_THAM_STACK}\\p{M}*|\\P{M}(?:${CONJUNCT}|\\p{M})*`, "gu");
const WORD = new RegExp(
  `(?:${TAI_THAM_STACK}|[\\p{L}\\p{N}])(?:${TAI_THAM_STACK}|(?=${CONJUNCT})\\p{M}\u200D|[\\p{L}\\p{N}\\p{M}])*`,
  "gu",
);
// NFKC leaves the legacy chillu spellings alone, so fold them into the atomic letters Unicode equates them with.
const LEGACY_CHILLU = /[ണനരലളക]്\u200D/gu;
const ATOMIC_CHILLU = new Map([
  ["ണ", "ൺ"],
  ["ന", "ൻ"],
  ["ര", "ർ"],
  ["ല", "ൽ"],
  ["ള", "ൾ"],
  ["ക", "ൿ"],
]);

// Older ICU versions split a sakot stack into two graphemes; count it as one on every runtime.
export function countProjectMonogramGraphemes(text: string, segmenter: Intl.Segmenter): number {
  return Array.from(segmenter.segment(text.replace(taiThamStack, "$1"))).length;
}

function splitGlyphs(value: string) {
  return value.match(GLYPH) ?? [];
}

export function projectMonogram(projectName: string): string {
  const words =
    projectName
      .normalize("NFKC")
      .replace(LEGACY_CHILLU, (sequence) => ATOMIC_CHILLU.get(sequence.charAt(0)) ?? sequence)
      .trim()
      .match(WORD) ?? [];
  const firstWord = words[0];
  if (!firstWord) return "PR";

  const glyphs = splitGlyphs(firstWord);
  const first = glyphs[0] ?? "P";
  if (SINGLE_GLYPH_SCRIPT.test(first)) return first;
  // A lone conjunct cluster (श्री, ថ្មី, က္က) already holds two consonants; repeating it would double the name.
  if (words.length === 1 && glyphs.length === 1 && LONE_STACK.test(first)) return first;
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
