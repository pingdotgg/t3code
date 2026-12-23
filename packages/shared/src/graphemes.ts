let segmenter: Intl.Segmenter | undefined;

const isSinhalaConsonant = (code: number) => code >= 0x0d9a && code <= 0x0dc6;

function continuesCluster(text: string, end: number): boolean {
  // Segmenter can put a dependent vowel sign (Myanmar ါ) in its own cluster.
  if (/^\p{M}/u.test(text.slice(end, end + 2))) return true;

  const prev = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  // NFKC spells Thai ำ and Lao ຳ as nikhahit + aa across two ICU clusters.
  if ((prev === 0x0e4d && next === 0x0e32) || (prev === 0x0ecd && next === 0x0eb2)) {
    return true;
  }

  // Sinhala conjuncts use al-lakuna + ZWJ (or ZWJ + al-lakuna), outside UAX #29 GB9c.
  return (
    end >= 3 &&
    isSinhalaConsonant(next) &&
    ((prev === 0x200d && text.charCodeAt(end - 2) === 0x0dca) ||
      (prev === 0x0dca && text.charCodeAt(end - 2) === 0x200d)) &&
    isSinhalaConsonant(text.charCodeAt(end - 3))
  );
}

// Built on first use: constructing ICU segmenters at import is a measurable share of server cold boot.
export function graphemeSegmenter(): Intl.Segmenter {
  // oxlint-disable-next-line t3code/no-hermes-unsupported-apis -- server and web only; mobile uses graphemeCutIndex from ./String
  return (segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" }));
}

/** Where the letter holding `text[index]` starts; `index` must be inside `text`. */
export function graphemeStart(text: string, index: number): number {
  const segments = graphemeSegmenter().segment(text);
  let start = segments.containing(index)!.index;
  while (start > 0 && continuesCluster(text, start)) {
    start = segments.containing(start - 1)!.index;
  }
  return start;
}

/** Where the letter holding `text[index]` ends; `index` must be inside `text`. */
export function graphemeEnd(text: string, index: number): number {
  const segments = graphemeSegmenter().segment(text);
  let end = index;
  do {
    const cluster = segments.containing(end)!;
    end = cluster.index + cluster.segment.length;
  } while (end < text.length && continuesCluster(text, end));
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
