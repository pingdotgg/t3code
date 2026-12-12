import { afterEach, describe, expect, it } from "vite-plus/test";

import { nextLocalHour } from "./scheduledTaskTimeZone.ts";

const originalTimeZone = process.env.TZ;

afterEach(() => {
  process.env.TZ = originalTimeZone;
});

describe("nextLocalHour", () => {
  it("rounds to the next local hour in a half-hour offset zone", () => {
    process.env.TZ = "Asia/Kolkata";
    // 10:10 IST; rounding to the UTC hour would suggest 10:30.
    expect(nextLocalHour(Date.parse("2026-03-10T04:40:00Z")).toISOString()).toBe(
      "2026-03-10T05:30:00.000Z",
    );
  });

  it("skips a half-hour daylight saving gap", () => {
    process.env.TZ = "Australia/Lord_Howe";
    // 01:10 local before 02:00 jumps to 02:30; suggest 03:00, not 02:30.
    expect(nextLocalHour(Date.parse("2026-10-03T14:40:00Z")).toISOString()).toBe(
      "2026-10-03T16:00:00.000Z",
    );
  });
});
