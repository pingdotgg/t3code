import { normalizeSearchQuery, PATH_QUERY_PREFIX_PATTERN } from "@t3tools/shared/searchRanking";

export type MatchRange = readonly [start: number, end: number];

// Accents only: Indic and Thai vowel signs are letters and still have to match.
const COMBINING_ACCENTS = /[̀-ͯ᪰-᫿᷀-᷿︠-︯]/g;

const foldCharacter = (char: string) => char.normalize("NFD").replace(COMBINING_ACCENTS, "");

// A letter and the marks or jamo that compose onto it (NFD が, 한) are one character.
// Nothing below U+0300 composes onto the character before it.
function composedCharacters(text: string): string[] {
  const chars: string[] = [];
  for (const char of text) {
    const previous = chars.at(-1);
    if (
      previous !== undefined &&
      char >= "\u0300" &&
      (previous + char).normalize("NFC") !== previous.normalize("NFC") + char.normalize("NFC")
    ) {
      chars[chars.length - 1] = previous + char;
    } else {
      chars.push(char);
    }
  }
  return chars;
}

/** apps/web's findMatchIndices: null when `value` does not hold the query as a subsequence. */
function findMatchIndices(value: string, rawQueryChars: ReadonlyArray<string>): number[] | null {
  // Accents and normalization form never block a highlight.
  const queryChars = rawQueryChars.map(foldCharacter).filter((char) => char.length > 0);
  if (queryChars.length === 0) return [];

  // Whole-string lowercasing keeps Greek final sigma (Σ → ς); it lengthens İ (to i̇) and shortens
  // nothing, so only a length change needs mapping back.
  const normalizedValue = value.toLowerCase();
  const sourceSpans: Array<MatchRange> = [];
  if (normalizedValue.length !== value.length) {
    let sourceOffset = 0;
    for (const char of value) {
      const span = [sourceOffset, sourceOffset + char.length] as const;
      for (let n = char.toLowerCase().length; n > 0; n -= 1) sourceSpans.push(span);
      sourceOffset = span[1];
    }
  }

  const indices: number[] = [];
  let queryIndex = 0;
  let offset = 0;
  let highlighting = false;
  for (const char of composedCharacters(normalizedValue)) {
    const folded = foldCharacter(char);
    const start = sourceSpans[offset]?.[0] ?? offset;
    const end = sourceSpans[offset + char.length - 1]?.[1] ?? offset + char.length;
    offset += char.length;
    // An accent has no match of its own; it joins the highlight of the letter before it.
    if (folded.length > 0 && queryIndex === queryChars.length) break;
    if (folded.length === 0 ? highlighting : folded === queryChars[queryIndex]) {
      for (let i = Math.max(start, (indices.at(-1) ?? -1) + 1); i < end; i += 1) indices.push(i);
      if (folded.length > 0) queryIndex += 1;
      highlighting = true;
    } else if (folded.length > 0) {
      highlighting = false;
    }
  }
  return queryIndex === queryChars.length ? indices : null;
}

function groupMatchRanges(indices: ReadonlyArray<number>): Array<MatchRange> {
  const ranges: Array<[number, number]> = [];
  for (const index of indices) {
    const previous = ranges.at(-1);
    if (previous !== undefined && previous[1] === index) previous[1] = index + 1;
    else ranges.push([index, index + 1]);
  }
  return ranges;
}

/**
 * apps/web's ProjectFilePicker highlights: the characters of `query` found in order in a file's
 * name and in its path. A row the server matched some other way shows none.
 */
export function fileMatchRanges(query: string) {
  const queryChars = composedCharacters(
    normalizeSearchQuery(query, { trimLeadingPattern: PATH_QUERY_PREFIX_PATTERN }).replaceAll(
      /\s/g,
      "",
    ),
  );
  return (value: string): ReadonlyArray<MatchRange> =>
    groupMatchRanges(findMatchIndices(value, queryChars) ?? []);
}
