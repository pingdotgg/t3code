import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { describe, expect, it } from "vite-plus/test";

import { wrappedSpendSince } from "./wrappedMachines.ts";
import { buildWrappedReport } from "./wrappedReport.ts";

const DAY_MS = 86_400_000;
const at = (day: string, hour = 12) => Date.parse(`${day}T00:00:00.000Z`) + hour * 3_600_000;

interface Priced {
  readonly day: string;
  readonly hour?: number;
  readonly model: "Opus 5.5" | "Haiku 4.5";
  readonly usd: number;
}

/** One thread a day, as a current server sends it. `missed` is what its uncounted turns weigh. */
function machine(
  name: string,
  priced: ReadonlyArray<Priced>,
  missed: ReadonlyArray<{ readonly day: string; readonly usd: number }> = [],
): WrappedHistory {
  const threads = [...priced, ...missed].map(({ day }) => `${name}:${day}`);
  const thread = (day: string) => threads.indexOf(`${name}:${day}`);
  const models = [
    { name: "Opus 5.5", family: "claude" },
    { name: "Haiku 4.5", family: "pi" },
  ] as const;
  const rows = priced.map(({ day, hour, model, usd }) => ({
    t: thread(day),
    m: models.findIndex((entry) => entry.name === model),
    d: model === "Opus 5.5" ? "claudeAgent" : "pi",
    dayMs: Math.floor(at(day, hour) / DAY_MS) * DAY_MS,
    usd,
  }));
  return {
    threads,
    models,
    prompts: Array.from({ length: 25 }, (_, index) => ({
      t: 0,
      at: at("2026-12-20") + index * 60_000,
      f: "claude" as const,
    })),
    settled: [],
    turns: [],
    tasks: [],
    spend: {
      since: Math.min(...priced.map(({ day, hour }) => at(day, hour))),
      items: rows.map(({ t, m, d, usd }) => ({ t, m, d, usd })),
      byDay: rows.map(({ t, dayMs, usd }) => [t, dayMs, usd] as const),
      days: rows.map(({ t, dayMs, m, d, usd }) => [t, dayMs, m, d, usd] as const),
      missed: missed.map(({ day, usd }) => [thread(day), at(day, 0), usd] as const),
    },
    namesRetired: 1,
  };
}

const spendOf = (histories: ReadonlyArray<WrappedHistory>, timeZone = "UTC") => {
  const spend = buildWrappedReport(histories, timeZone).spend;
  return {
    since: spend?.since,
    until: spend?.until,
    totalUsd: spend?.totalUsd,
    peakDay: spend?.peakDay?.day,
    topModel: spend?.models[0]?.model.name,
    recentUsd: spend?.recentUsd,
    recentMissed: spend?.recentMissed,
  };
};

describe("Wrapped's spend period", () => {
  it("starts where a provider's turns began to be counted", () => {
    // One early Claude turn, then Pi: two turns stored without counts and one counted at $26.
    const histories = [
      machine(
        "desk",
        [
          { day: "2026-10-01", model: "Opus 5.5", usd: 1 },
          { day: "2026-12-15", model: "Haiku 4.5", usd: 26 },
        ],
        [
          { day: "2026-11-06", usd: 26 },
          { day: "2026-11-25", usd: 26 },
        ],
      ),
    ];
    expect(spendOf(histories)).toEqual({
      since: "2026-12-15",
      until: "2026-12-15",
      totalUsd: 26,
      peakDay: "2026-12-15",
      topModel: "Haiku 4.5",
      recentUsd: 26,
      recentMissed: true,
    });
    expect(wrappedSpendSince(histories)).toBe(at("2026-12-15", 0));
  });

  it("starts later on every machine, and keeps a slide the whole year earned", () => {
    // 100 uncounted Pi turns at the $1 a counted one cost, between Claude's day and Pi's.
    const histories = [
      machine("desk", [{ day: "2026-10-01", model: "Opus 5.5", usd: 25 }]),
      machine(
        "laptop",
        [{ day: "2026-12-14", model: "Haiku 4.5", usd: 10 }],
        [
          { day: "2026-10-15", usd: 50 },
          { day: "2026-11-06", usd: 50 },
        ],
      ),
    ];
    expect(spendOf(histories)).toMatchObject({
      since: "2026-12-14",
      totalUsd: 10,
      peakDay: "2026-12-14",
      topModel: "Haiku 4.5",
    });
  });

  it("names a later start by its UTC day, like the peak", () => {
    const histories = [
      machine(
        "desk",
        [
          { day: "2026-10-01", model: "Opus 5.5", usd: 25 },
          { day: "2026-12-14", hour: 22, model: "Haiku 4.5", usd: 30 },
        ],
        [{ day: "2026-11-06", usd: 300 }],
      ),
    ];
    expect(spendOf(histories, "Asia/Tokyo")).toMatchObject({
      since: "2026-12-14",
      until: "2026-12-14",
      peakDay: "2026-12-14",
    });
  });

  it("keeps the start when the uncounted turns were cheap", () => {
    // Claude at $40 a day beside Pi turns that would have cost $1 a day until they were counted.
    const days = ["2026-10-01", "2026-10-02", "2026-12-14", "2026-12-15"];
    const histories = [
      machine(
        "desk",
        [
          ...days.map((day) => ({ day, model: "Opus 5.5" as const, usd: 40 })),
          { day: "2026-12-16", model: "Haiku 4.5", usd: 1 },
        ],
        days.map((day) => ({ day, usd: 1 })),
      ),
    ];
    expect(spendOf(histories)).toMatchObject({
      since: "2026-10-01",
      totalUsd: 161,
      topModel: "Opus 5.5",
      recentMissed: true,
    });
    expect(wrappedSpendSince(histories)).toBe(at("2026-10-01"));
  });
});
