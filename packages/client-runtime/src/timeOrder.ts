/**
 * Orders items by timestamp. Callers pass items oldest first (as providers list commits and
 * comments), so ties keep that order and newest first reverses it instead of sorting descending.
 */
export function orderByTime<T>(
  items: ReadonlyArray<T>,
  timestamp: (item: T) => string,
  newestFirst: boolean,
): T[] {
  // Host timestamps may carry UTC offsets, so compare instants rather than text.
  const ordered = items
    .map((item) => ({ item, at: Date.parse(timestamp(item)) || 0 }))
    .sort((left, right) => left.at - right.at)
    .map(({ item }) => item);
  return newestFirst ? ordered.reverse() : ordered;
}
