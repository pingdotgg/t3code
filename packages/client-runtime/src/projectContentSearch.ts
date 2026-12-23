/** A file path as content search shows it: the file name, then the folder it sits in. */
function splitSearchPath(path: string): {
  readonly name: string;
  readonly directory: string;
} {
  const separator = path.lastIndexOf("/");
  return separator === -1
    ? { name: path, directory: "" }
    : { name: path.slice(separator + 1), directory: path.slice(0, separator) };
}

export interface ContentSearchGroup<A> {
  readonly path: string;
  readonly name: string;
  readonly directory: string;
  /** Each match with its index in the flat result list, which keyboard selection walks. */
  readonly matches: ReadonlyArray<{ readonly match: A; readonly resultIndex: number }>;
}

/** Matches grouped under their file, files in first-match order. */
export function groupContentMatches<A extends { readonly path: string }>(
  matches: ReadonlyArray<A>,
): ReadonlyArray<ContentSearchGroup<A>> {
  const groups = new Map<string, Array<{ readonly match: A; readonly resultIndex: number }>>();
  matches.forEach((match, resultIndex) => {
    const group = groups.get(match.path);
    if (group) group.push({ match, resultIndex });
    else groups.set(match.path, [{ match, resultIndex }]);
  });
  return [...groups].map(([path, grouped]) => ({
    path,
    ...splitSearchPath(path),
    matches: grouped,
  }));
}

/** How many distinct files the matches fall in. */
export const contentSearchFileCount = (matches: ReadonlyArray<{ readonly path: string }>) =>
  new Set(matches.map((match) => match.path)).size;

/**
 * A matched line split into runs at token and match boundaries, each run marked matched or not
 * and carrying the syntax token it came from. Ranges are clamped to the line and merged.
 */
export function splitMatchedLine<T extends { readonly content: string; readonly offset: number }>(
  line: string,
  ranges: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  tokens: ReadonlyArray<T>,
): ReadonlyArray<{ readonly text: string; readonly matched: boolean; readonly token: T }> {
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges
    .map((range) => ({
      start: Math.max(0, Math.min(line.length, range.start)),
      end: Math.max(0, Math.min(line.length, range.end)),
    }))
    .filter((range) => range.end > range.start)
    .sort((left, right) => left.start - right.start)) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push(range);
  }
  const runs: Array<{ readonly text: string; readonly matched: boolean; readonly token: T }> = [];
  const push = (start: number, end: number, matched: boolean, token: T) => {
    if (end > start) runs.push({ text: line.slice(start, end), matched, token });
  };
  for (const token of tokens) {
    const tokenEnd = token.offset + token.content.length;
    let cursor = token.offset;
    for (const range of merged) {
      if (range.end <= cursor) continue;
      if (range.start >= tokenEnd) break;
      push(cursor, Math.max(cursor, range.start), false, token);
      cursor = Math.max(cursor, range.start);
      const end = Math.min(tokenEnd, range.end);
      push(cursor, end, true, token);
      cursor = end;
    }
    push(cursor, tokenEnd, false, token);
  }
  return runs;
}
