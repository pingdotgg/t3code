// Matches the client's concurrent patch reads, so a hovered file waits behind at most one batch.
const PREFETCH_CONCURRENCY = 4;
const PREFETCH_MAX_FILE_LINES = 3_000;
const PREFETCH_MAX_TOTAL_LINES = 50_000;

/**
 * The next patches to read in the background: the urgent file first, then `order`, while fewer
 * than `PREFETCH_CONCURRENCY` reads are in flight. Large files and anything past the line budget
 * wait until someone asks for them; an urgent file skips both limits.
 */
export function pickPrefetchPaths({
  order,
  urgent,
  requested,
  inFlight,
  lineCount,
}: {
  order: ReadonlyArray<string>;
  urgent: string | null;
  requested: ReadonlySet<string>;
  inFlight: number;
  lineCount: (path: string) => number;
}): string[] {
  const picks: string[] = [];
  if (urgent !== null && !requested.has(urgent)) picks.push(urgent);
  let slots = PREFETCH_CONCURRENCY - inFlight - picks.length;
  let budget = PREFETCH_MAX_TOTAL_LINES;
  for (const path of requested) budget -= lineCount(path);
  for (const path of order) {
    if (slots <= 0) break;
    if (requested.has(path) || picks.includes(path)) continue;
    const lines = lineCount(path);
    if (lines > PREFETCH_MAX_FILE_LINES || lines > budget) continue;
    picks.push(path);
    budget -= lines;
    slots -= 1;
  }
  return picks;
}

/** Files from the one in view downward, then upward from it, nearest first. */
export function prefetchOrder(paths: ReadonlyArray<string>, anchor: string | null): string[] {
  const start = anchor === null ? 0 : Math.max(paths.indexOf(anchor), 0);
  return [...paths.slice(start), ...paths.slice(0, start).toReversed()];
}
