import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { formatCompactRelativeTime, msUntilRelativeTimeChange } from "./relativeTime.ts";

const at = "2026-10-19T12:00:00.000Z";
const timestamp = Date.parse(at);

describe("relative time", () => {
  it.each([
    [59_999, "now", "1m"],
    [3_599_999, "59m", "1h"],
    [86_399_999, "23h", "1d"],
  ] as const)("updates at the next boundary after %i ms", (elapsed, before, after) => {
    const nowMs = timestamp + elapsed;
    expect(formatCompactRelativeTime(at, mSource, nowMs)).toBe(before);
    expect(msUntilRelativeTimeChange(at, nowMs)).toBe(1);
    expect(formatCompactRelativeTime(at, mSource, nowMs + 1)).toBe(after);
  });
});
