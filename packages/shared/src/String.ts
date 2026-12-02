// Thai/Lao AM vowels (U+0E33, U+0EB3) are Lo letters with SpacingMark grapheme-break class.
const EXTENDER = /[\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u0e33\u0eb3]/u;
const EMOJI_EXTENDER = /[\p{Grapheme_Extend}\p{Emoji_Modifier}]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const ZWJ = "\u200d";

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

  return `${characters.slice(0, end).join("").trimEnd()}...`;
}
