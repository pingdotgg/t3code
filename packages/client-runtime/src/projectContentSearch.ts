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

/** Fixed heights of the grouped result list, in any one unit. */
export interface ContentSearchListSizes {
  readonly row: number;
  readonly header: number;
  /** Space below each file's rows. */
  readonly gap: number;
  /** Space above the first and below the last file. */
  readonly padding: number;
}

/** A half-open range of display positions: rows in file order, then line order. */
export interface ContentSearchRowRange {
  readonly start: number;
  readonly end: number;
}

/**
 * Where each grouped row sits in a list of fixed-height file headers and rows, so a window of
 * it can be rendered with spacers standing in for the rest.
 */
export function contentSearchListLayout(
  groups: ReadonlyArray<{ readonly matches: ReadonlyArray<{ readonly resultIndex: number }> }>,
  sizes: ContentSearchListSizes,
) {
  const groupStarts: Array<number> = [];
  const groupOfPosition: Array<number> = [];
  const positionOfResult: Array<number> = [];
  groups.forEach((group, groupIndex) => {
    groupStarts.push(groupOfPosition.length);
    for (const { resultIndex } of group.matches) {
      positionOfResult[resultIndex] = groupOfPosition.length;
      groupOfPosition.push(groupIndex);
    }
  });
  const count = groupOfPosition.length;
  groupStarts.push(count);
  /** Top of a file's section; `groups.length` gives the bottom of the last one. */
  const sectionTop = (groupIndex: number) =>
    sizes.padding +
    groupIndex * (sizes.header + sizes.gap) +
    (groupStarts[groupIndex] ?? count) * sizes.row;
  const rowTop = (position: number) =>
    sectionTop(groupOfPosition[position] ?? groups.length) +
    sizes.header +
    (position - (groupStarts[groupOfPosition[position] ?? groups.length] ?? count)) * sizes.row;
  const firstPosition = (predicate: (position: number) => boolean) => {
    let low = 0;
    let high = count;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (predicate(middle)) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  /** Rows that overlap the span from `top` to `bottom`. */
  const rangeBetween = (top: number, bottom: number): ContentSearchRowRange => {
    const start = firstPosition((position) => rowTop(position) + sizes.row > top);
    return {
      start,
      end: Math.max(
        start,
        firstPosition((position) => rowTop(position) >= bottom),
      ),
    };
  };
  return {
    count,
    groupStarts,
    groupOfPosition,
    positionOfResult,
    sectionTop,
    rowTop,
    height: sectionTop(groups.length) + sizes.padding,
    rangeBetween,
    /**
     * Where a viewport lands after scrolling a row to its nearest edge, as `scrollIntoView` does,
     * keeping `insetTop` and `insetBottom` clear of it.
     */
    scrollTopFor: (
      position: number,
      viewport: {
        readonly scrollTop: number;
        readonly height: number;
        readonly insetTop: number;
        readonly insetBottom: number;
      },
    ) => {
      const top = rowTop(position) - viewport.insetTop;
      const bottom = rowTop(position) + sizes.row + viewport.insetBottom;
      const scrollTop =
        top < viewport.scrollTop
          ? top
          : bottom > viewport.scrollTop + viewport.height
            ? bottom - viewport.height
            : viewport.scrollTop;
      return Math.max(
        0,
        Math.min(scrollTop, sectionTop(groups.length) + sizes.padding - viewport.height),
      );
    },
  };
}
