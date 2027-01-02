export type MarkdownRange = readonly [start: number, end: number];

/**
 * Whether an offset is inside any `[start, end)` range, in one pass over the ranges. They must be
 * sorted by start (they may nest or overlap), and each call's offset at or after the last one's.
 */
export function ascendingRangeLookup(
  ranges: ReadonlyArray<MarkdownRange>,
): (offset: number) => boolean {
  let next = 0;
  let reach = 0;
  return (offset) => {
    for (; next < ranges.length && ranges[next]![0] <= offset; next++) {
      reach = Math.max(reach, ranges[next]![1]);
    }
    return offset < reach;
  };
}

// Stars that stand for a name in a path, not emphasis: `src/*.ts`, `apps/*/src`.
export const PATH_WILDCARDS = /(?<=[/\\])\*(?=[/\\]|\.[\w{*?[])/g;
/** Takes a wildcard's place while emphasis is read. A noncharacter, so no text holds it. */
export const PATH_WILDCARD_STAND_IN = "\uFDD0";
