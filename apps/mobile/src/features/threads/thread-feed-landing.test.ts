import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  isThreadFeedLanded,
  markThreadFeedLanded,
  resetThreadFeedLandingForTests,
  subscribeThreadFeedLanding,
} from "./thread-feed-landing";

afterEach(() => {
  resetThreadFeedLandingForTests();
});

describe("thread-feed-landing", () => {
  it("retains the parent thread landed state across nested thread push/pop", () => {
    const parentKey = "env-1:parent";
    const childKey = "env-1:child";
    expect(isThreadFeedLanded(parentKey)).toBe(false);
    expect(isThreadFeedLanded(null)).toBe(false);

    markThreadFeedLanded(parentKey);
    expect(isThreadFeedLanded(parentKey)).toBe(true);
    expect(isThreadFeedLanded(childKey)).toBe(false);

    markThreadFeedLanded(childKey);
    expect(isThreadFeedLanded(childKey)).toBe(true);
    expect(isThreadFeedLanded(parentKey)).toBe(true);
  });

  it("notifies listeners only when a thread lands for the first time", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeThreadFeedLanding(listener);
    try {
      markThreadFeedLanded("env-1:a");
      expect(listener).toHaveBeenCalledTimes(1);

      markThreadFeedLanded("env-1:a");
      expect(listener).toHaveBeenCalledTimes(1);

      markThreadFeedLanded("env-1:b");
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it("evicts the least-recently landed key past the 64-entry bound", () => {
    for (let i = 0; i < 64; i += 1) {
      markThreadFeedLanded(`env-1:thread-${i}`);
    }
    // Touch thread-0 so thread-1 becomes the oldest entry.
    markThreadFeedLanded("env-1:thread-0");
    markThreadFeedLanded("env-1:thread-64");

    expect(isThreadFeedLanded("env-1:thread-0")).toBe(true);
    expect(isThreadFeedLanded("env-1:thread-1")).toBe(false);
    expect(isThreadFeedLanded("env-1:thread-64")).toBe(true);
  });
});
