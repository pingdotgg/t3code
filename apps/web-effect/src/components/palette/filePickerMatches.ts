import { normalizeSearchQuery, PATH_QUERY_PREFIX_PATTERN } from "@t3tools/shared/searchRanking";

export type MatchRange = readonly [start: number, end: number];

// Accents only: Indic and Thai vowel signs are letters and still have to match.
const COMBINING_ACCENTS = /[̀-ͯ᪰-᫿᷀-᷿︠-︯]/g;

const foldCharacter = (char: string) =>
  char.length === 1 && char <= "\x7f" ? char : char.normalize("NFD").replace(COMBINING_ACCENTS, "");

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

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// A bold part is shaped alone, so a highlight inside 👍🏽 or किताबें takes the whole cluster.
function wholeGraphemes(value: string, indices: ReadonlyArray<number>): number[] {
  const segments = graphemes.segment(value);
  const whole: number[] = [];
  for (const [start, end] of groupMatchRanges(indices)) {
    const last = segments.containing(end - 1);
    const first = segments.containing(start);
    if (last === undefined || first === undefined) continue;
    const from = Math.max(first.index, (whole.at(-1) ?? -1) + 1);
    for (let i = from; i < last.index + last.segment.length; i += 1) whole.push(i);
  }
  return whole;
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
  return queryIndex === queryChars.length ? wholeGraphemes(value, indices) : null;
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
  return (
    path: string,
  ): { readonly name: ReadonlyArray<MatchRange>; readonly path: ReadonlyArray<MatchRange> } => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const nameIndices = findMatchIndices(name, queryChars);
    // The path bolds the name's match, not the first letters it finds across folder names.
    const pathIndices =
      nameIndices?.map((index) => index + path.length - name.length) ??
      findMatchIndices(path, queryChars);
    return {
      name: groupMatchRanges(nameIndices ?? []),
      path: groupMatchRanges(pathIndices ?? []),
    };
  };
}
