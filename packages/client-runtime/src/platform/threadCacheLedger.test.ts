import { describe, expect, it } from "vite-plus/test";

import {
  recordThreadCacheSave,
  THREAD_CACHE_LIMITS,
  type ThreadCacheLedger,
} from "./threadCacheLedger.ts";

const now = 1_700_000_000_000;
const saves = (count: number, bytes: number, savedAt = now): ThreadCacheLedger =>
  Array.from({ length: count }, (_, index) => ({ key: `thread-${index}`, savedAt, bytes }));

describe("recordThreadCacheSave", () => {
  it.each([
    ["rows", saves(THREAD_CACHE_LIMITS.rows, 1), ["thread-0"]],
    ["bytes", saves(4, THREAD_CACHE_LIMITS.bytes / 4), ["thread-0"]],
    ["age", saves(2, 1, now - THREAD_CACHE_LIMITS.ageMs - 1), ["thread-0", "thread-1"]],
    ["nothing", saves(THREAD_CACHE_LIMITS.rows - 1, 1), []],
  ])("drops the oldest saves past the limit on %s", (_limit, ledger, evicted) => {
    const saved = { key: "newest", savedAt: now, bytes: 1 };
    expect(recordThreadCacheSave(ledger, saved)).toEqual({
      ledger: [...ledger.slice(evicted.length), saved],
      evicted,
    });
  });

  it("moves a thread saved again to the newest place", () => {
    const saved = { key: "thread-0", savedAt: now, bytes: 2 };
    expect(recordThreadCacheSave(saves(2, 1), saved)).toEqual({
      ledger: [{ key: "thread-1", savedAt: now, bytes: 1 }, saved],
      evicted: [],
    });
  });
});
