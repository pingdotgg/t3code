// Thai/Lao AM vowels (U+0E33, U+0EB3) are Lo letters with SpacingMark grapheme-break class.
const EXTENDER = /[\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u0e33\u0eb3]/u;
const EMOJI_EXTENDER = /[\p{Grapheme_Extend}\p{Emoji_Modifier}]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const PREPEND =
  /[\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u0D4E\u{110BD}\u{110CD}\u{111C2}\u{111C3}\u{113D1}\u{1193F}\u{11941}\u{11A84}-\u{11A89}\u{11D46}\u{11F02}]/u;
const CONTROL = /^(?:[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]|(?=\p{Cn})\p{Default_Ignorable_Code_Point})$/u;
const ZWJ = "\u200d";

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

  while (end > 0 && EXTENDER.test(characters[end] ?? "")) {
    end -= 1;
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
