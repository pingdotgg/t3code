// One ideograph or syllable block already reads as a compact mark; two look bulky.
const SINGLE_GLYPH_SCRIPT = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;

function splitGlyphs(value: string) {
  // A Devanagari virama joins the next consonant into the same conjunct (क्ष).
  return (
    value.match(/\P{M}(?:\u094D\u200D?[\u0915-\u0939\u0958-\u095F\u0978-\u097F]|\p{M})*/gu) ?? []
  );
}

export function projectMonogram(projectName: string): string {
  const words =
    projectName
      .normalize("NFKC")
      .trim()
      .match(
        /[\p{L}\p{N}](?:\u094D\u200D(?=[\u0915-\u0939\u0958-\u095F\u0978-\u097F])|[\p{L}\p{N}\p{M}])*/gu,
      ) ?? [];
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
