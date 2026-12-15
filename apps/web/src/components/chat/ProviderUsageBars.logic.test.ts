import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { providerUsageBars } from "./ProviderUsageBars.logic";

const limits: ServerProviderUsageLimits = {
  checkedAt: "2026-10-30T11:59:00.000Z",
  windows: [
    { id: "five_hour", kind: "session", label: "Session", usedPercent: 5 },
    {
      id: "seven_day_opus",
      kind: "weekly",
      label: "Opus",
      modelIds: ["opus"],
      usedPercent: 90,
    },
    {
      id: "seven_day",
      kind: "weekly",
      label: "Weekly",
      usedPercent: 40,
      resetsAt: "2026-11-02T00:00:00.000Z",
    },
  ],
};

describe("providerUsageBars", () => {
  it("picks the account-wide session and weekly windows", () => {
    const bars = providerUsageBars(limits, true);
    expect(bars?.session?.percent).toBe(5);
    expect(bars?.weekly).toEqual({
      label: "Weekly",
      percent: 40,
      resetsAt: "2026-11-02T00:00:00.000Z",
    });
  });

  it("shows what is left when the setting displays remaining", () => {
    expect(providerUsageBars(limits, false)?.session?.percent).toBe(95);
  });

  it("returns null without a reading", () => {
    expect(providerUsageBars(undefined, true)).toBeNull();
    expect(providerUsageBars({ ...limits, windows: [] }, true)).toBeNull();
  });
});
