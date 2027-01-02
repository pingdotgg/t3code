import { create } from "fontkitten";

const ENGLISH_SAMPLE = "The quick brown fox jumps over the lazy dog.";

export interface FontDetails {
  readonly family: string;
  readonly style: string;
  readonly monospace: boolean;
  readonly axes: readonly {
    readonly tag: string;
    readonly name: string;
    readonly min: number;
    readonly default: number;
    readonly max: number;
  }[];
  readonly characters: readonly string[];
  readonly hasLetters: boolean;
  readonly hasLatin: boolean;
  /** Set when the letters are blank and only spell icon names, as in Material Icons. */
  readonly iconSample: string;
  readonly supported: (character: string) => boolean;
}

/** Reads what the browser does not expose: names, axes and which characters the font holds. */
export function readFontDetails(bytes: ArrayBuffer): FontDetails | null {
  try {
    // The reader only uses the Uint8Array side of Node's Buffer.
    const file = create(new Uint8Array(bytes) as Parameters<typeof create>[0]);
    const font = "fonts" in file ? file.fonts[0] : file;
    if (!font) return null;
    // Older character tables list ranges with holes that map to no glyph.
    const codes = new Set(font.characterSet.filter((code) => font.hasGlyphForCodePoint(code)));
    const has = (character: string) => codes.has(character.codePointAt(0)!);
    const characters = [...codes]
      .sort((a, b) => a - b)
      .map((code) => String.fromCodePoint(code))
      // Private-use characters stay: icon fonts are made of them.
      .filter((character) => !/[\p{Cc}\p{Cf}\p{Cs}\p{Cn}\p{Z}]/u.test(character));
    const blank = (character: string) =>
      (font.glyphForCodePoint(character.codePointAt(0)!)?.path.bbox.width ?? 0) <= 0;
    const icons = characters.filter((character) => /\p{Co}/u.test(character));
    const hasLetters = characters.some((character) => /\p{L}/u.test(character));
    // Color fonts can have no outlines at all, so the icons must have some.
    const spellsIcons =
      hasLetters &&
      !icons.every(blank) &&
      characters.every((character) => !/\p{L}/u.test(character) || blank(character));
    const drawnIcons: string[] = [];
    // Stops at 40 because measuring every icon can take seconds.
    for (const icon of spellsIcons ? icons : []) {
      if (drawnIcons.length === 40) break;
      if (!blank(icon)) drawnIcons.push(icon);
    }
    const advance = (letter: string) => font.glyphForCodePoint(letter.charCodeAt(0)).advanceWidth;
    return {
      family: font.familyName,
      style: font.subfamilyName,
      monospace:
        "iW".split("").every((letter) => codes.has(letter.charCodeAt(0))) &&
        advance("i") === advance("W"),
      axes: Object.entries(font.variationAxes).flatMap(([tag, axis]) =>
        axis && axis.max > axis.min ? [{ tag, ...axis }] : [],
      ),
      characters,
      hasLetters,
      // Subsets for other scripts often keep a stray Latin letter, so ask for half of one case.
      hasLatin:
        !spellsIcons &&
        [/[a-z]/, /[A-Z]/].some(
          (letters) => characters.filter((character) => letters.test(character)).length >= 13,
        ),
      iconSample: drawnIcons.join(""),
      // Browsers also draw an accented letter from its base letter and accent.
      supported: (character) =>
        /[\s\p{DI}]/u.test(character) ||
        has(character) ||
        [...character.normalize("NFD")].every(has),
    };
  } catch {
    return null;
  }
}

/** The reader's own pangram if the font can write it, then English, then the font's own letters. */
export function fontSample(pangram: string, details: FontDetails | null): string {
  if (!details) return pangram;
  if (details.iconSample) return details.iconSample;
  const fits = (text: string) =>
    [...text].every((character) => !/\p{L}/u.test(character) || details.supported(character));
  if (fits(pangram)) return pangram;
  if (fits(ENGLISH_SAMPLE)) return ENGLISH_SAMPLE;
  return details.characters
    .filter((character) => /\p{L}/u.test(character))
    .slice(0, 40)
    .join("");
}

/** Splits text into runs the font can and cannot draw. */
export function splitByCoverage(text: string, supported: (character: string) => boolean) {
  const runs: { start: number; text: string; covered: boolean }[] = [];
  let start = 0;
  // A letter typed with a separate accent is drawn with the font's combined one.
  for (const character of text.normalize("NFC")) {
    const covered = supported(character);
    const last = runs.at(-1);
    if (last?.covered === covered) last.text += character;
    else runs.push({ start, text: character, covered });
    start += character.length;
  }
  return runs;
}
