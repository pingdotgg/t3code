let segmenter: Intl.Segmenter | undefined;

// Built on first use: constructing ICU segmenters at import is a measurable share of server cold boot.
export function graphemeSegmenter(): Intl.Segmenter {
  return (segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" }));
}

export function graphemePrefix(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;

  // Include the code point at the cut without copying a potentially huge tail into ICU.
  const segments = graphemeSegmenter().segment(text.slice(0, limit + 2));
  let end = segments.containing(limit)!.index;
  // Segmenter can put a dependent vowel sign (Myanmar ါ) in its own cluster.
  while (end > 0 && /^\p{M}/u.test(text.slice(end, end + 2))) {
    end = segments.containing(end - 1)!.index;
  }
  return text.slice(0, end);
}
