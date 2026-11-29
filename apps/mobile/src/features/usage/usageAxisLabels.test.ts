import { describe, expect, it } from "vite-plus/test";

import { usageAxisHourLabel } from "./usageAxisLabels";

describe("usageAxisHourLabel", () => {
  it("follows the system 24-hour preference in the default locale", () => {
    expect(usageAxisHourLabel("2026-09-05T15:00:00.000Z", "en", "UTC", true)).toBe("15:00");
    expect(usageAxisHourLabel("2026-09-05T15:00:00.000Z", "en", "UTC", false)).toBe("3 PM");
  });
});
