export interface FindMatch {
  readonly row: number;
  readonly occurrence: number;
}

export interface FindSearch {
  /** Match counts per row from text outside the DOM; null until that count ends. */
  readonly indexed: readonly number[] | null;
  /** Match counts read from mounted rows. They win: the DOM is what the reader sees. */
  readonly measured: ReadonlyMap<number, number>;
  readonly active: FindMatch | null;
  /** Each step bumps this, so stepping to the same match scrolls it back into view. */
  readonly revealId: number;
}

export const EMPTY_FIND_SEARCH: FindSearch = {
  indexed: null,
  measured: new Map(),
  active: null,
  revealId: 0,
};

/** A row's match count, or undefined while it is neither mounted nor counted. */
const knownCountAt = (search: FindSearch, row: number) =>
  search.measured.get(row) ?? search.indexed?.[row];

export const findCountAt = (search: FindSearch, row: number) => knownCountAt(search, row) ?? 0;

/** The first match at or after `from`, wrapping to the start of the file. */
function firstMatchFrom(search: FindSearch, from: FindMatch, rowCount: number): FindMatch | null {
  // `from` can be past the last row, such as in a file that got shorter: that is the first row.
  const start = from.row < rowCount ? from : { row: 0, occurrence: 0 };
  for (let step = 0; step <= rowCount; step++) {
    const row = (start.row + step) % rowCount;
    const occurrence = step === 0 ? start.occurrence : 0;
    if (occurrence < findCountAt(search, row)) return { row, occurrence };
  }
  return null;
}

export function stepFindMatch(
  search: FindSearch,
  direction: 1 | -1,
  rowCount: number,
): FindMatch | null {
  const { active } = search;
  if (!active) return firstMatchFrom(search, { row: 0, occurrence: 0 }, rowCount);
  const occurrence = active.occurrence + direction;
  if (occurrence >= 0 && occurrence < findCountAt(search, active.row)) {
    return { row: active.row, occurrence };
  }
  for (let step = 1; step <= rowCount; step++) {
    const row = (((active.row + direction * step) % rowCount) + rowCount) % rowCount;
    const count = findCountAt(search, row);
    if (count > 0) return { row, occurrence: direction > 0 ? 0 : count - 1 };
  }
  return null;
}

/**
 * After counts change: keeps the active match while it is still a match, or picks the first
 * one from `from` once every row is counted (`counted`).
 */
export function withActiveFindMatch(
  search: FindSearch,
  from: FindMatch,
  rowCount: number,
  counted: boolean,
): FindSearch {
  const { active } = search;
  // Until every row is counted, the first match could be in a row not counted yet.
  if (!active) {
    return counted ? { ...search, active: firstMatchFrom(search, from, rowCount) } : search;
  }
  // During a recount, a row outside the DOM has no count yet. Its match stays active until
  // the row is counted. A row with no match left, or gone from the file, waits for every
  // row to be counted, as the next match can be in a row not counted yet.
  const count = active.row < rowCount ? knownCountAt(search, active.row) : 0;
  if (count === undefined || active.occurrence < count || (count === 0 && !counted)) return search;
  // The row now shows fewer matches than before, or than its text outside the DOM predicted.
  return {
    ...search,
    active:
      count > 0
        ? { row: active.row, occurrence: count - 1 }
        : firstMatchFrom(search, { row: active.row + 1, occurrence: 0 }, rowCount),
  };
}
