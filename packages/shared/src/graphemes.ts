let segmenter: Intl.Segmenter | undefined;

// Built on first use: constructing ICU segmenters at import is a measurable share of server cold boot.
export function graphemeSegmenter(): Intl.Segmenter {
  // oxlint-disable-next-line t3code/no-hermes-unsupported-apis -- server and web only; mobile uses graphemeCutIndex from ./String
  return (segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" }));
}

// UAX #29 breaks inside these letters: Sinhala conjuncts joined by ZWJ, and Thai/Lao AM vowels
// spelled as two characters, with or without a tone mark.
const JOINED_LETTER_END =
  /(?:(?:\u0DCA\u200D|\u200D\u0DCA)[\u0D9A-\u0DC6]|\u0E4D[\u0E48-\u0E4B]?\u0E32|\u0ECD[\u0EC8-\u0ECB]?\u0EB2)$/;

/** Whether the last character of `text` continues the letter before it. Three characters are enough. */
export const endsInJoinedLetter = (text: string) => JOINED_LETTER_END.test(text);

// Segmenter can also put a dependent vowel sign (Myanmar ါ) in its own cluster.
const continuesLetter = (text: string, index: number) =>
  /^\p{M}/u.test(text.slice(index, index + 2)) ||
  endsInJoinedLetter(text.slice(Math.max(0, index - 2), index + 1));

/** Where the letter, flag or emoji containing `text[index]` starts. Pass `segments` to reuse them. */
export function graphemeStart(
  text: string,
  index: number,
  segments = graphemeSegmenter().segment(text),
): number {
  if (index >= text.length) return text.length;
  let start = segments.containing(index)!.index;
  while (start > 0 && continuesLetter(text, start)) start = segments.containing(start - 1)!.index;
  return start;
}

/** Where the letter, flag or emoji containing `text[index]` ends. */
export function graphemeEnd(
  text: string,
  index: number,
  segments = graphemeSegmenter().segment(text),
): number {
  let end = index;
  do {
    const cluster = segments.containing(end)!;
    end = cluster.index + cluster.segment.length;
  } while (end < text.length && continuesLetter(text, end));
  return end;
}

/**
 * Up to `limit` UTF-16 units of `text` without splitting a flag, joined emoji or accented letter.
 * A first cluster longer than `limit` is cut between code points so some text is always kept.
 */
export function graphemePrefix(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;

  // Adjacent ASCII units break except for CRLF. Non-ASCII needs the full cluster rules.
  if (
    Number.isInteger(limit) &&
    text.charCodeAt(limit - 1) < 128 &&
    text.charCodeAt(limit) < 128 &&
    !(text[limit - 1] === "\r" && text[limit] === "\n")
  ) {
    return text.slice(0, limit);
  }

  // Include the code point at the cut without copying a potentially huge tail into ICU.
  const end = graphemeStart(text.slice(0, limit + 2), limit);
  return end > 0 ? text.slice(0, end) : text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

/** `graphemePrefix` for limits that count code points instead of UTF-16 units. */
export function graphemePrefixByCodePoints(text: string, limit: number): string {
  let units = 0;
  let count = 0;
  for (const character of text) {
    if (count++ === limit) return graphemePrefix(text, units);
    units += character.length;
  }
  return text;
}
