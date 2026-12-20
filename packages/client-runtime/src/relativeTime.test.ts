import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  formatCompactRelativeTime,
  formatRelativeTimeSentence,
  msUntilRelativeTimeChange,
  openedAgo,
} from "./relativeTime.ts";

const at = "2026-07-05T00:00:00Z";
const timestamp = Date.parse(at);
const compact = (isoDate: string, nowMs: number) =>
  formatCompactRelativeTime(isoDate, mFallback, nowMs);

describe("relative time", () => {
  it.each([
    [59_999, "now", "1m"],
    [119_999, "1m", "2m"],
    [3_599_999, "59m", "1h"],
    [7_199_999, "1h", "2h"],
    [86_399_999, "23h", "1d"],
    [172_799_999, "1d", "2d"],
  ] as const)("updates at the next boundary after %i ms", (elapsed, before, after) => {
    const nowMs = timestamp + elapsed;
    expect(compact(at, nowMs)).toBe(before);
    expect(msUntilRelativeTimeChange(at, nowMs)).toBe(1);
    expect(compact(at, nowMs + 1)).toBe(after);
  });

  it.each([
    [0, 60_000],
    [60_000, 60_000],
    [3_600_000, 3_600_000],
    [86_400_000, 86_400_000],
  ])("waits a full label interval at %i ms", (elapsed, delay) => {
    expect(msUntilRelativeTimeChange(at, timestamp + elapsed)).toBe(delay);
  });

  it("hides an invalid timestamp", () => {
    expect(compact("invalid", timestamp)).toBe("");
    expect(msUntilRelativeTimeChange("invalid", timestamp)).toBeNull();
  });

  it("waits until a future timestamp is a minute old, with bounded timers", () => {
    expect(compact(at, timestamp - 30_000)).toBe("now");
    expect(msUntilRelativeTimeChange(at, timestamp - 30_000)).toBe(90_000);
    expect(msUntilRelativeTimeChange(at, timestamp - 30 * 86_400_000)).toBe(86_400_000);
  });

  it.each([
    [0, "Opened just now"],
    [5 * 60_000, "Opened 5m ago"],
    [3 * 3_600_000, "Opened 3h ago"],
    [2 * 86_400_000, "Opened 2d ago"],
  ])("says a whole sentence at %i ms", (elapsed, sentence) => {
    expect(formatRelativeTimeSentence(at, openedAgo, mFallback, timestamp + elapsed)).toBe(
      sentence,
    );
  });
});
