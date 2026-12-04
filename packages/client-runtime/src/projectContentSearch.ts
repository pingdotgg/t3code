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

/** Sorted, clamped, merged highlight ranges for a matched line, split into plain and matched runs. */
export function splitMatchedLine(
  line: string,
  ranges: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): ReadonlyArray<{ readonly text: string; readonly matched: boolean }> {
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
  const runs: Array<{ readonly text: string; readonly matched: boolean }> = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor) runs.push({ text: line.slice(cursor, range.start), matched: false });
    runs.push({ text: line.slice(range.start, range.end), matched: true });
    cursor = range.end;
  }
  if (cursor < line.length) runs.push({ text: line.slice(cursor), matched: false });
  return runs;
}
