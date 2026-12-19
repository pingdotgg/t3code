const ARRIVAL_WINDOW_MS = 3_000;

interface FeedRow {
  readonly id: string;
  readonly type: string;
  readonly agentsOnly?: boolean;
}

/**
 * Rows the feed keeps last while a run goes on or a message waits; new rows join above them. They
 * show work, not messages, and can leave the feed for a render as a run starts, so they never arrive.
 */
function staysLast(row: FeedRow): boolean {
  return (
    row.type === "thinking" ||
    row.type === "pending-fold" ||
    row.type === "guest-pending" ||
    (row.type === "run-fold" && row.agentsOnly === true)
  );
}

export type FeedArrivals = (rowId: string) => boolean;

export const noFeedArrivals: FeedArrivals = () => false;

/**
 * Tells the rows that joined the end of a feed from the rows it opened with, loaded above, or
 * scrolls back to, so only the first play their arrival. The list mounts a new row some renders
 * after its feed changed, so a row stays an arrival for a few seconds.
 */
export function createFeedArrivalObserver(now: () => number = Date.now) {
  let observed: ReadonlyArray<FeedRow> | null = null;
  let known: ReadonlySet<string> | null = null;
  const arrivedAt = new Map<string, number>();
  const isArriving: FeedArrivals = (rowId) => {
    const at = arrivedAt.get(rowId);
    return at !== undefined && now() - at < ARRIVAL_WINDOW_MS;
  };
  return (rows: ReadonlyArray<FeedRow>): FeedArrivals => {
    if (rows === observed) return isArriving;
    observed = rows;
    const time = now();
    for (const [rowId, at] of arrivedAt) {
      if (time - at >= ARRIVAL_WINDOW_MS) arrivedAt.delete(rowId);
    }
    if (known !== null) {
      let lastSettled = rows.length - 1;
      while (
        lastSettled >= 0 &&
        (staysLast(rows[lastSettled]!) || !known.has(rows[lastSettled]!.id))
      ) {
        lastSettled -= 1;
      }
      // With no row in common the feed was replaced, as when its first page loads.
      if (lastSettled >= 0) {
        for (let index = lastSettled + 1; index < rows.length; index += 1) {
          const row = rows[index]!;
          if (!staysLast(row) && !known.has(row.id)) arrivedAt.set(row.id, time);
        }
      }
    }
    known = new Set(rows.map((row) => row.id));
    return isArriving;
  };
}
