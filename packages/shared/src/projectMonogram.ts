import { countGraphemes } from "unicode-segmenter/grapheme";

const ASCII_ONLY = /^[\x00-\x7F]*$/;
const ASCII_WORD = /[A-Za-z0-9]+/g;

// One ideograph or syllable block already reads as a compact mark; two look bulky.
const SINGLE_GLYPH_SCRIPT = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;
const TAI_THAM_CONSONANT = "[\u1A20-\u1A54]";
const TAI_THAM_EXTEND = "[\u1A56\u1A58-\u1A5E\u1A62\u1A65-\u1A6C\u1A73-\u1A7C\u1A7F\u200D]";
const TAI_THAM_CONJUNCT = `\u1A60${TAI_THAM_EXTEND}*${TAI_THAM_CONSONANT}`;
const TAI_THAM_STACK = `(${TAI_THAM_CONSONANT})(?:${TAI_THAM_EXTEND}*${TAI_THAM_CONJUNCT})+`;

// A Tibetan subjoined consonant (U+0F90–U+0FBC) already stacks under the letter before it (སྒྲ, སྐ).
const LONE_TIBETAN_STACK = "^\\p{sc=Tibetan}\\p{M}*[\u0F90-\u0FBC]";

// A Brahmic virama or Khmer coeng joins the next consonant of its own script into one conjunct (क्ष, ক্ষ, ខ្ម, က္က, ᬓ᭄ᬱ, ꦏ꧀ꦱ).
// Malayalam virama + ZWJ spells a legacy chillu (ര്\u200D = ർ), not a conjunct, so it takes no optional ZWJ.
const INDIC_CONJUNCTS = [
  ["Devanagari", "\u094D\u200D?[\u0915-\u0939\u0958-\u095F\u0978-\u097F]"],
  ["Bengali", "(?:\u09CD\u200D?|\u200D\u09CD)[\u0995-\u09B9\u09DC-\u09DF\u09F0\u09F1]"],
  ["Gurmukhi", "\u0A4D\u200D?[\u0A15-\u0A39\u0A59-\u0A5E]"],
  ["Gujarati", "\u0ACD\u200D?[\u0A95-\u0AB9\u0AF9]"],
  ["Oriya", "\u0B4D\u200D?[\u0B15-\u0B39\u0B5C-\u0B5F\u0B71]"],
  ["Telugu", "\u0C4D\u200D?[\u0C15-\u0C39\u0C58-\u0C5A\u0C5D]"],
  ["Kannada", "\u0CCD\u200D?[\u0C95-\u0CB9\u0CDD\u0CDE]"],
  ["Malayalam", "\u0D4D[\u0D15-\u0D3A]"],
  ["Brahmi", "\u{11046}\u200D?[\u{11013}-\u{11037}]"],
  ["Grantha", "\u{1134D}\u200D?[\u{11315}-\u{11339}]"],
  ["Siddham", "\u{115BF}\u200D?[\u{1158E}-\u{115AE}]"],
] as const;
// Kawi is Unicode 15, newer than Safari 16.4 can name as \p{sc=Kawi}, so it matches by block.
const STACKED_CONJUNCT =
  "(?:\u0DCA\u200D|\u200D\u0DCA)[\u0D9A-\u0DC6]|\u1039[\u1000-\u1021]|\u1B44[\u1B0B\u1B0C\u1B13-\u1B33\u1B45-\u1B4C]|\u1BAB\u200D?[\u1B8A-\u1BA0\u1BAE\u1BAF\u1BBB-\u1BBD]|\uA9C0[\uA989-\uA98B\uA98F-\uA9B2]|\uAAF6\u200D?[\uAAE0-\uAAEA\uABC0-\uABDA]|(?<=\\p{sc=Chakma})\u{11133}\u200D?[\u{11107}-\u{11126}\u{11144}\u{11147}]|(?<=\\p{sc=Newa})\u{11442}\u200D?[\u{1140E}-\u{11434}]|(?<=[\u{11F00}-\u{11F5F}])\u{11F42}\u200D?[\u{11F12}-\u{11F33}]";

// UAX #29 excludes these vowel and tone signs from SpacingMark, though they belong to the letter.
const EXCLUDED_SPACING_MARKS =
  /[\u102B\u102C\u1038\u1062-\u1064\u1067-\u106D\u1083\u1087-\u108C\u108F\u109A-\u109C\u1A61\u1A63\u1A64\uAA7B\uAA7D\u{11720}\u{11721}]/gu;

interface UnicodeMonogramPatterns {
  readonly taiThamStack: RegExp;
  readonly loneStack: RegExp;
  readonly glyph: RegExp;
  readonly word: RegExp;
  readonly conjunctCluster: RegExp;
}

// Compile the complex Unicode script RegExps only when a non-ASCII project name is encountered.
let cachedUnicodePatterns: UnicodeMonogramPatterns | undefined;
function getUnicodePatterns(): UnicodeMonogramPatterns {
  if (cachedUnicodePatterns !== undefined) return cachedUnicodePatterns;
  const indicConjunct = INDIC_CONJUNCTS.map(([, pattern]) => pattern).join("|");
  const conjunct = `${indicConjunct}|\u17D2[\u1780-\u17A2]|${STACKED_CONJUNCT}`;
  const loneIndicConjunct = INDIC_CONJUNCTS.map(
    ([script, pattern]) => `^\\p{sc=${script}}\\p{M}*${pattern}`,
  ).join("|");
  cachedUnicodePatterns = {
    taiThamStack: new RegExp(TAI_THAM_STACK, "gu"),
    loneStack: new RegExp(
      `\u17D2|${STACKED_CONJUNCT}|${TAI_THAM_STACK}|${loneIndicConjunct}|${LONE_TIBETAN_STACK}`,
      "u",
    ),
    glyph: new RegExp(`${TAI_THAM_STACK}\\p{M}*|\\P{M}(?:${conjunct}|\\p{M})*`, "gu"),
    word: new RegExp(
      `(?:${TAI_THAM_STACK}|[\\p{L}\\p{N}])(?:${TAI_THAM_STACK}|(?=${conjunct})(?:\\p{M}\u200D|\u200D\\p{M})|[\\p{L}\\p{N}\\p{M}])*`,
      "gu",
    ),
    conjunctCluster: new RegExp(
      `([\\p{L}\\p{N}]\\p{M}*)(?:(?:${conjunct})(?:(?!${conjunct})\\p{M})*)+`,
      "gu",
    ),
  };
  return cachedUnicodePatterns;
}

// ICU splits some conjuncts (Kannada, Gurmukhi, Sinhala, older Tai Tham) across graphemes.
export function countProjectMonogramGraphemes(text: string, segmenter?: Intl.Segmenter): number {
  if (ASCII_ONLY.test(text)) {
    return segmenter ? Array.from(segmenter.segment(text)).length : countGraphemes(text);
  }
  const patterns = getUnicodePatterns();
  const normalized = text
    .replace(patterns.taiThamStack, "$1")
    .replace(patterns.conjunctCluster, "$1")
    .replace(EXCLUDED_SPACING_MARKS, "")
    // NFKC spells Thai ำ and Lao ຳ as nikhahit plus aa, still one vowel of the letter.
    .replace(/(?<=[\u0E4D\u0ECD])[\u0E32\u0EB2]/gu, "");
  return segmenter ? Array.from(segmenter.segment(normalized)).length : countGraphemes(normalized);
}

function splitGlyphs(value: string) {
  return value.match(getUnicodePatterns().glyph) ?? [];
}

export function projectMonogram(projectName: string): string {
  if (ASCII_ONLY.test(projectName)) {
    const words = projectName.match(ASCII_WORD);
    const firstWord = words?.[0];
    if (!firstWord) return "PR";
    const first = firstWord[0]!;
    let second: string | undefined;
    for (let i = 1; i < firstWord.length; i++) {
      const code = firstWord.charCodeAt(i);
      if (code >= 48 && code <= 57) {
        second = firstWord[i]!;
        break;
      }
    }
    second ??= words.length > 1 ? words[words.length - 1]![0]! : firstWord[firstWord.length - 1]!;
    return `${first.toUpperCase()}${second.toUpperCase()}`;
  }

  const patterns = getUnicodePatterns();
  // NFKC splits Thai ำ and Lao ຳ into a combining nikhahit plus aa (สำ → สํา), so leave them whole.
  const normalized = projectName.replace(/[^\u0E33\u0EB3]+/gu, (part) => part.normalize("NFKC"));
  const words = normalized.trim().match(patterns.word) ?? [];
  const firstWord = words[0];
  if (!firstWord) return "PR";

  const glyphs = splitGlyphs(firstWord);
  const first = glyphs[0] ?? "P";
  if (SINGLE_GLYPH_SCRIPT.test(first)) return first;
  // A lone conjunct cluster (श्री, ថ្មី, က္က) already holds two consonants; repeating it would double the name.
  if (words.length === 1 && glyphs.length === 1 && patterns.loneStack.test(first)) return first;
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
