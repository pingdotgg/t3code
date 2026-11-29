import { splitGraphemes } from "unicode-segmenter/grapheme";

// One ideograph or syllable block already reads as a compact mark; two look bulky.
const SINGLE_GLYPH_SCRIPT = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;

function monogramWords(name: string): string[][] {
  const words: string[][] = [];
  for (const run of name.matchAll(/[\p{L}\p{N}][\p{L}\p{N}\p{M}\u200D]*/gu)) {
    let word: string[] = [];
    for (const grapheme of splitGraphemes(run[0])) {
      if (!/^[\p{L}\p{N}]/u.test(grapheme)) continue;
      // A joiner without a following letter in its grapheme forms a word boundary.
      const glyph = grapheme.replace(/\u200D[\p{M}\u200D]*$/u, "");
      word.push(glyph);
      if (glyph !== grapheme) {
        words.push(word);
        word = [];
      }
    }
    if (word.length > 0) words.push(word);
  }
  return words;
}

export function projectMonogram(projectName: string): string {
  const words = monogramWords(projectName.normalize("NFKC"));
  const glyphs = words[0];
  const first = glyphs?.[0];
  if (!first) return "PR";
  if (SINGLE_GLYPH_SCRIPT.test(first)) return first;
  const second =
    glyphs.slice(1).find((glyph) => /\p{N}/u.test(glyph)) ??
    (words.length > 1 ? words.at(-1)?.[0] : glyphs.at(-1)) ??
    first;
  return `${upperInitial(first)}${upperInitial(second)}`;
}

// Some letters uppercase to several (ß → SS); keep one per slot so neither initial is lost.
function upperInitial(glyph: string) {
  const [initial] = splitGraphemes(glyph.toUpperCase());
  return initial ?? glyph;
}
