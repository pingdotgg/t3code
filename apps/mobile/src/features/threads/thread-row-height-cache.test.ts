import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clearThreadRowHeightCache,
  configureThreadRowHeightPersistence,
  exportThreadRowHeightSnapshot,
  flushThreadRowHeightPersistence,
  getCachedThreadRowHeight,
  hydrateThreadRowHeightSnapshot,
  recordThreadRowHeight,
  type ThreadRowHeightSnapshot,
} from "./thread-row-height-cache";

afterEach(() => {
  configureThreadRowHeightPersistence(null);
  clearThreadRowHeightCache();
  vi.useRealTimers();
});

describe("thread-row-height-cache", () => {
  it("keys cached heights by (threadKey, Math.round(contentWidth), Math.round(fontSize * 10))", () => {
    recordThreadRowHeight("env-1:t1", 780.2, 16.04, "msg-1", 142.6);
    expect(getCachedThreadRowHeight("env-1:t1", 779.8, 15.96, "msg-1")).toBe(143);
    expect(getCachedThreadRowHeight("env-1:t1", 780, 18, "msg-1")).toBeUndefined();
    expect(getCachedThreadRowHeight("env-1:t1", 390, 16, "msg-1")).toBeUndefined();
    expect(getCachedThreadRowHeight("env-1:t2", 780, 16, "msg-1")).toBeUndefined();
  });

  it("never stores or returns cached heights for rows showing a gap control", () => {
    recordThreadRowHeight("env-1:t1", 780, 16, "msg-gap", 220, { hasGapControl: true });
    expect(getCachedThreadRowHeight("env-1:t1", 780, 16, "msg-gap")).toBeUndefined();

    // Even when a clean non-gap height was cached earlier, reading with hasGapControl skips it.
    recordThreadRowHeight("env-1:t1", 780, 16, "msg-clean", 160, { hasGapControl: false });
    expect(getCachedThreadRowHeight("env-1:t1", 780, 16, "msg-clean")).toBe(160);
    expect(
      getCachedThreadRowHeight("env-1:t1", 780, 16, "msg-clean", { hasGapControl: true }),
    ).toBeUndefined();

    // Recording with hasGapControl must not overwrite the clean cached height.
    recordThreadRowHeight("env-1:t1", 780, 16, "msg-clean", 216, { hasGapControl: true });
    expect(getCachedThreadRowHeight("env-1:t1", 780, 16, "msg-clean")).toBe(160);
  });

  it("bounds rows per bucket and total thread-width buckets via LRU eviction", () => {
    for (let i = 0; i < 65; i += 1) {
      recordThreadRowHeight("env-1:t1", 780, 16, `msg-${i}`, 100 + i);
    }
    expect(getCachedThreadRowHeight("env-1:t1", 780, 16, "msg-0")).toBeUndefined();
    expect(getCachedThreadRowHeight("env-1:t1", 780, 16, "msg-64")).toBe(164);

    clearThreadRowHeightCache();
    for (let i = 0; i < 65; i += 1) {
      recordThreadRowHeight(`env-1:t-${i}`, 780, 16, "msg-1", 120);
    }
    expect(getCachedThreadRowHeight("env-1:t-0", 780, 16, "msg-1")).toBeUndefined();
    expect(getCachedThreadRowHeight("env-1:t-64", 780, 16, "msg-1")).toBe(120);
  });

  it("supports pluggable boot-snapshot hydration and debounced persistence", () => {
    vi.useFakeTimers();
    let persisted: ThreadRowHeightSnapshot | null = {
      version: 1,
      buckets: [{ key: "env-1:boot@780@160", heights: [["msg-boot", 188]] }],
    };
    const write = vi.fn((snapshot: ThreadRowHeightSnapshot) => {
      persisted = snapshot;
    });
    configureThreadRowHeightPersistence({
      read: () => persisted,
      write,
    });

    // Flushing when nothing changed since hydration is a no-op.
    flushThreadRowHeightPersistence();
    expect(write).not.toHaveBeenCalled();

    expect(getCachedThreadRowHeight("env-1:boot", 780, 16, "msg-boot")).toBe(188);

    recordThreadRowHeight("env-1:boot", 780, 16, "msg-new", 240);
    expect(write).not.toHaveBeenCalled();

    vi.advanceTimersByTime(450);
    expect(write).toHaveBeenCalledTimes(1);
    expect(persisted?.buckets).toEqual([
      {
        key: "env-1:boot@780@160",
        heights: [
          ["msg-boot", 188],
          ["msg-new", 240],
        ],
      },
    ]);

    const snapshot = exportThreadRowHeightSnapshot();
    clearThreadRowHeightCache();
    expect(getCachedThreadRowHeight("env-1:boot", 780, 16, "msg-new")).toBeUndefined();
    hydrateThreadRowHeightSnapshot(snapshot);
    expect(getCachedThreadRowHeight("env-1:boot", 780, 16, "msg-new")).toBe(240);

    recordThreadRowHeight("env-1:boot", 780, 16, "msg-flush", 310);
    flushThreadRowHeightPersistence();
    expect(write).toHaveBeenCalledTimes(2);
  });
});
