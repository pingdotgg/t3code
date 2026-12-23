import type { ProjectEntry } from "@t3tools/contracts";
import { joinsPrecedingLetter } from "@t3tools/shared/graphemes";
import { normalizeSearchQuery, PATH_QUERY_PREFIX_PATTERN } from "@t3tools/shared/searchRanking";

export const PROJECT_FILE_PICKER_RESULT_LIMIT = 200;

export interface ProjectFilePickerMatch {
  readonly name: string;
  readonly nameMatchIndices: ReadonlyArray<number>;
  readonly path: string;
  readonly pathMatchIndices: ReadonlyArray<number>;
}

const ASCII = /^[\x00-\x7f]*$/;
// Accents only: Indic and Thai vowel signs are letters and still have to match.
const COMBINING_ACCENTS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\ufe20-\ufe2f]/g;

function foldCharacter(char: string) {
  if (char.length === 1 && char <= "\x7f") return char;
  return char.normalize("NFD").replace(COMBINING_ACCENTS, "").replace("ς", "σ");
}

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
    const covered = whole.at(-1) ?? -1;
    // An earlier match widened over this one: skip it without walking its cluster again.
    if (end - 1 <= covered) continue;
    let last = segments.containing(end - 1)!;
    let to = last.index + last.segment.length;
    while (joinsPrecedingLetter(value, to)) {
      last = segments.containing(to)!;
      to = last.index + last.segment.length;
    }
    let first = Math.max(segments.containing(start)!.index, covered + 1);
    while (first > covered + 1 && joinsPrecedingLetter(value, first)) {
      first = segments.containing(first - 1)!.index;
    }
    for (let i = first; i < to; i += 1) whole.push(i);
  }
  return whole;
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Return null for unmatched subsequences; server-matched entries still render without highlights. */
function findMatchIndices(value: string, queryChars: ReadonlyArray<string>): number[] | null {
  if (queryChars.length === 0) return [];

  // Whole-string lowercasing preserves context-sensitive rules like Greek final sigma (Σ → ς).
  const normalizedValue = value.toLowerCase();
  const indices: number[] = [];
  let offset = 0;
  if (ASCII.test(value)) {
    // Each folded query character must match exactly one ASCII character.
    for (const char of queryChars) {
      if (char.length !== 1) return null;
      const index = normalizedValue.indexOf(char, offset);
      if (index === -1) return null;
      indices.push(index);
      offset = index + 1;
    }
    return indices;
  }

  // Lowercasing lengthens İ (to i̇) and shortens nothing, so only a length change needs mapping back.
  const sourceSpans: Array<readonly [number, number]> = [];
  if (normalizedValue.length !== value.length) {
    let sourceOffset = 0;
    for (const char of value) {
      const span = [sourceOffset, sourceOffset + char.length] as const;
      for (let n = char.toLowerCase().length; n > 0; n -= 1) sourceSpans.push(span);
      sourceOffset = span[1];
    }
  }

  let queryIndex = 0;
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

export function groupMatchRanges(
  indices: ReadonlyArray<number>,
): Array<readonly [start: number, end: number]> {
  const ranges: Array<[number, number]> = [];
  for (const index of indices) {
    const previous = ranges.at(-1);
    if (previous && previous[1] === index) {
      previous[1] = index + 1;
    } else {
      ranges.push([index, index + 1]);
    }
  }
  return ranges;
}

/** Preserve server ranking and query normalization while filtering files and computing highlights. */
export function getProjectFilePickerMatches(
  entries: ReadonlyArray<ProjectEntry>,
  rawQuery: string,
  limit = PROJECT_FILE_PICKER_RESULT_LIMIT,
): ProjectFilePickerMatch[] {
  if (limit <= 0) return [];

  const queryChars = composedCharacters(
    normalizeSearchQuery(rawQuery, {
      trimLeadingPattern: PATH_QUERY_PREFIX_PATTERN,
    }).replaceAll(/\s/g, ""),
  )
    .map(foldCharacter)
    .filter((char) => char.length > 0);
  const matches: ProjectFilePickerMatch[] = [];

  for (const entry of entries) {
    if (entry.kind !== "file") continue;

    const name = fileName(entry.path);
    const nameMatchIndices = findMatchIndices(name, queryChars);
    // The path bolds the name's match, not the first letters it finds across folder names.
    const pathMatchIndices =
      nameMatchIndices?.map((index) => index + entry.path.length - name.length) ??
      findMatchIndices(entry.path, queryChars);
    matches.push({
      name,
      nameMatchIndices: nameMatchIndices ?? [],
      path: entry.path,
      pathMatchIndices: pathMatchIndices ?? [],
    });
    if (matches.length >= limit) break;
  }

  return matches;
}
