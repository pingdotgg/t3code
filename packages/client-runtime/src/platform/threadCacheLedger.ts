import * as Schema from "effect/Schema";

/** What the saved threads of one environment may take on a device. */
export const THREAD_CACHE_LIMITS = {
  rows: 128,
  bytes: 32 * 1024 * 1024,
  ageMs: 30 * 24 * 60 * 60_000,
} as const;

/** The saved threads of one environment, oldest save first. */
export const ThreadCacheLedger = Schema.Array(
  Schema.Struct({ key: Schema.String, savedAt: Schema.Number, bytes: Schema.Number }),
);
export type ThreadCacheLedger = typeof ThreadCacheLedger.Type;

/**
 * Adds a save to the ledger and names the saves that no longer fit. A thread removed by other
 * means may stay listed: it is dropped like any old save, and deleting it again does nothing.
 */
export function recordThreadCacheSave(
  ledger: ThreadCacheLedger,
  saved: ThreadCacheLedger[number],
): { readonly ledger: ThreadCacheLedger; readonly evicted: ReadonlyArray<string> } {
  const older = ledger.filter((entry) => entry.key !== saved.key);
  let bytes = saved.bytes;
  let first = older.length;
  while (first > 0) {
    const entry = older[first - 1]!;
    bytes += entry.bytes;
    if (
      older.length - first + 2 > THREAD_CACHE_LIMITS.rows ||
      bytes > THREAD_CACHE_LIMITS.bytes ||
      entry.savedAt < saved.savedAt - THREAD_CACHE_LIMITS.ageMs
    ) {
      break;
    }
    first -= 1;
  }
  return {
    ledger: [...older.slice(first), saved],
    evicted: older.slice(0, first).map((entry) => entry.key),
  };
}
