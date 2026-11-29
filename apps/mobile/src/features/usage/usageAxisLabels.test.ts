import { describe, expect, it } from "vite-plus/test";

import { usageAxisHourLabel } from "./usageAxisLabels";

const afternoon = "2026-06-15T15:00:00.000Z";

describe("usageAxisHourLabel", () => {
  it("follows the phone's 24-hour clock in English", () => {
    expect(usageAxisHourLabel(afternoon, "en", true, "UTC")).toBe("15:00");
    expect(usageAxisHourLabel(afternoon, "en", false, "UTC")).toBe("3 PM");
  });

  it("follows the phone's 12-hour clock in a 24-hour language", () => {
    expect(usageAxisHourLabel(afternoon, "de", true, "UTC")).toBe("15 Uhr");
    expect(usageAxisHourLabel(afternoon, "de", false, "UTC")).toMatch(/^3\sPM$/);
  });
});
