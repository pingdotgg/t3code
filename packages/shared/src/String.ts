// Thai/Lao AM vowels (U+0E33, U+0EB3) are Lo letters with SpacingMark grapheme-break class.
const EXTENDER = /[\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u0e33\u0eb3]/u;
const EMOJI_EXTENDER = /[\p{Grapheme_Extend}\p{Emoji_Modifier}]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const PREPEND =
  /[\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u0D4E\u{110BD}\u{110CD}\u{111C2}\u{111C3}\u{113D1}\u{1193F}\u{11941}\u{11A84}-\u{11A89}\u{11D46}\u{11F02}]/u;
const CONTROL = /^(?:[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]|(?=\p{Cn})\p{Default_Ignorable_Code_Point})$/u;
const ZWJ = "\u200d";
// UAX #29 GB9c: an Indic consonant after a virama joins the previous consonant's cluster.
const CONJUNCT_LINKER = /[\u094D\u09CD\u0ACD\u0B4D\u0C4D\u0D4D]/u;
const CONJUNCT_CONSONANT =
  /[\u0915-\u0939\u0958-\u095F\u0978-\u097F\u0995-\u09A8\u09AA-\u09B0\u09B2\u09B6-\u09B9\u09DC\u09DD\u09DF\u09F0\u09F1\u0A95-\u0AA8\u0AAA-\u0AB0\u0AB2\u0AB3\u0AB5-\u0AB9\u0AF9\u0B15-\u0B28\u0B2A-\u0B30\u0B32\u0B33\u0B35-\u0B39\u0B5C\u0B5D\u0B5F\u0B71\u0C15-\u0C28\u0C2A-\u0C39\u0C58-\u0C5A\u0D15-\u0D3A]/u;
// Indic_Conjunct_Break=Extend: grapheme extenders and ZWJ, but not ZWNJ, which explicitly breaks the conjunct.
const CONJUNCT_EXTEND = /(?!\u200c)[\p{Grapheme_Extend}\p{Emoji_Modifier}\u200d]/u;

/** Trims a cut prefix, also dropping trailing Prepend characters that would join `next` (UAX #29 GB9b). */
export function trimCutPrefix(prefix: string, next: string): string {
  const trimmed = prefix.trimEnd();
  const after = trimmed.length < prefix.length ? prefix.slice(trimmed.length) : next;
  const cp = after.codePointAt(0);
  const c = cp === undefined ? "" : String.fromCodePoint(cp);
  if (!c || (CONTROL.test(c) && !PREPEND.test(c) && !EXTENDER.test(c) && c !== ZWJ)) return trimmed;
  let end = trimmed.length;
  while (end > 0) {
    const ch = Array.from(trimmed.slice(Math.max(0, end - 2), end)).at(-1) ?? "";
    if (!PREPEND.test(ch)) break;
    end -= ch.length;
  }
  return end === trimmed.length
    ? trimmed
    : trimCutPrefix(trimmed.slice(0, end), trimmed.slice(end));
}

export function truncate(text: string, maxLength = 50): string {
  const trimmed = text.trim();
  let end = Math.trunc(maxLength);
  const characters: string[] = [];
  for (const character of trimmed) {
    characters.push(character);
    // A joiner exactly at the cutoff may join the next pictograph.
    if (maxLength >= 0 && characters.length === end + 2) break;
  }
  if (characters.length <= maxLength) {
    return trimmed;
  }

  // GB9: a joiner always belongs to the character before it.
  while (end > 0 && (EXTENDER.test(characters[end] ?? "") || characters[end] === ZWJ)) {
    end -= 1;
  }
  while (end > 0 && CONJUNCT_CONSONANT.test(characters[end] ?? "")) {
    let start = end - 1;
    let linked = false;
    while (start > 0 && CONJUNCT_EXTEND.test(characters[start] ?? "")) {
      linked ||= CONJUNCT_LINKER.test(characters[start] ?? "");
      start -= 1;
    }
    if (!linked || !CONJUNCT_CONSONANT.test(characters[start] ?? "")) break;
    end = start;
  }
  while (end > 0) {
    const joiner = characters[end] === ZWJ ? end : end - 1;
    if (characters[joiner] !== ZWJ || !PICTOGRAPH.test(characters[joiner + 1] ?? "")) break;

    let start = joiner - 1;
    while (EMOJI_EXTENDER.test(characters[start] ?? "")) {
      start -= 1;
    }
    if (!PICTOGRAPH.test(characters[start] ?? "")) break;
    end = start;
  }

  // Regional indicators pair up from the start of their run, so an odd count
  // before the cut means it would split a flag.
  if (/\p{RI}/u.test(characters[end] ?? "")) {
    let pairedIndicators = 0;
    while (/\p{RI}/u.test(characters[end - 1 - pairedIndicators] ?? "")) {
      pairedIndicators += 1;
    }
    end -= pairedIndicators % 2;
  }

  return `${trimCutPrefix(characters.slice(0, end).join(""), characters[end] ?? "")}...`;
}
