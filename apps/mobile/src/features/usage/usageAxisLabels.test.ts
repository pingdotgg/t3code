import { describe, expect, it } from "vite-plus/test";

import { usageAxisHourLabel } from "./usageAxisLabels";

describe("usageAxisHourLabel", () => {
  const sampleHour = "2026-09-05T15:00:00.000Z";

  it("formats axis hours using the system 24-hour preference", () => {
    expect(usageAxisHourLabel(sampleHour, "en", "UTC", true)).toBe("15:00");
    expect(usageAxisHourLabel(sampleHour, "en", "UTC", false)).toBe("3 PM");
    expect(usageAxisHourLabel(sampleHour, "de", "UTC", true)).toContain("15");
    expect(usageAxisHourLabel(sampleHour, "de", "UTC", false)).toMatch(/3\s?(?:PM|nachm\.)/i);
  });
});
