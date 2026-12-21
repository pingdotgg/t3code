let segmenter: Intl.Segmenter | undefined;

// Built on first use: constructing ICU segmenters at import is a measurable share of server cold boot.
export function graphemeSegmenter(): Intl.Segmenter {
  // oxlint-disable-next-line t3code/no-hermes-unsupported-apis -- server and web only; mobile uses graphemeCutIndex from ./String
  return (segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" }));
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
  const segments = graphemeSegmenter().segment(text.slice(0, limit + 2));
  let end = segments.containing(limit)!.index;
  // Segmenter can put a dependent vowel sign (Myanmar ါ) in its own cluster.
  while (end > 0 && /^\p{M}/u.test(text.slice(end, end + 2))) {
    end = segments.containing(end - 1)!.index;
  }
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
