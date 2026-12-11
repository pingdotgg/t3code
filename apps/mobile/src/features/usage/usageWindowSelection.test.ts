import { describe, expect, it } from "vite-plus/test";

import { currentUsageWindow } from "./usageWindowSelection";

const noon = new Date(2026, 11, 8, 12, 0);
const fourMinutesLater = new Date(2026, 11, 8, 12, 4);

describe("currentUsageWindow", () => {
  it("moves a retained 24h window up to now, so newer usage is in range", () => {
    const retained = currentUsageWindow(1, undefined, noon);
    const selected = currentUsageWindow(1, retained, fourMinutesLater);
    expect(selected.untilTime).toBe(fourMinutesLater.toISOString());
  });

  it("keeps a retained day window until midnight, so its query is reused", () => {
    const retained = currentUsageWindow(30, undefined, noon);
    expect(currentUsageWindow(30, retained, fourMinutesLater)).toBe(retained);
    const nextDay = new Date(2026, 11, 9, 0, 1);
    expect(currentUsageWindow(30, retained, nextDay)).not.toBe(retained);
  });
});
