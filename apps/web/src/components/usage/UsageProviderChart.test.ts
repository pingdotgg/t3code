import { describe, expect, it } from "vite-plus/test";

import { buildPeriodColumns } from "./UsageProviderChart";

const usage = (costUsd: number, totalTokens: number, unpriced = false) => ({
  costUsd,
  totalTokens,
  records: 1,
  unpricedRecords: unpriced ? 1 : 0,
});

describe("buildPeriodColumns", () => {
  const days = ["2026-08-01", "2026-08-02", "2026-08-03"];
  const byDay = new Map([
    [
      "2026-08-01",
      {
        day: "2026-08-01",
        ...usage(42, 432),
        records: 5,
        unpricedRecords: 1,
        byProvider: new Map([
          ["codex" as const, usage(10, 100)],
          ["claude" as const, usage(20, 200)],
          ["pi" as const, usage(5, 50)],
          ["codey" as const, usage(0, 12, true)],
          ["muse" as const, usage(7, 70)],
        ]),
      },
    ],
    [
      "2026-08-03",
      {
        day: "2026-08-03",
        ...usage(0, 7, true),
        byProvider: new Map([["codey" as const, usage(0, 7, true)]]),
      },
    ],
  ]);

  it("keeps band values absolute rather than cumulative", () => {
    const [first, empty, last] = buildPeriodColumns(days, byDay, "cost");

    expect(first?.bands.map(({ provider, value }) => ({ provider, value }))).toEqual([
      { provider: "codex", value: 10 },
      { provider: "claude", value: 20 },
      { provider: "grok", value: 0 },
      { provider: "cursor", value: 0 },
      { provider: "opencode", value: 0 },
      { provider: "antigravity", value: 0 },
      { provider: "pi", value: 5 },
      { provider: "codey", value: 0 },
      { provider: "muse", value: 7 },
    ]);
    expect(first?.bands.filter((band) => band.unpriced).map((band) => band.provider)).toEqual([
      "codey",
    ]);
    expect([first?.unpriced, empty?.unpriced, last?.unpriced]).toEqual([false, false, true]);
  });
});
