import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { describe, expect, it } from "vite-plus/test";

import { wrappedMachines } from "./wrappedMachines.ts";
import { buildWrappedReport } from "./wrappedReport.ts";

const DAY_MS = 86_400_000;
const at = (day: string, hour = 12) => Date.parse(`${day}T00:00:00.000Z`) + hour * 3_600_000;

interface Priced {
  readonly day: string;
  readonly hour?: number;
  readonly model: "Opus 5.5" | "Haiku 4.5";
  readonly usd: number;
  readonly turns?: number;
}

/** One thread a day, as a current server sends it. `missed` are Pi turns stored without counts. */
function machine(
  name: string,
  priced: ReadonlyArray<Priced>,
  missed: ReadonlyArray<{ readonly day: string; readonly turns: number }> = [],
  hasRecentStoppedTurns = false,
): WrappedHistory {
  const threads = [...priced, ...missed].map(({ day }) => `${name}:${day}`);
  const thread = (day: string) => threads.indexOf(`${name}:${day}`);
  const models = [
    { name: "Opus 5.5", family: "claude" },
    { name: "Haiku 4.5", family: "pi" },
  ] as const;
  const rows = priced.map(({ day, hour, model, usd, turns = 1 }) => ({
    t: thread(day),
    m: models.findIndex((entry) => entry.name === model),
    d: model === "Opus 5.5" ? "claudeAgent" : "pi",
    dayMs: Math.floor(at(day, hour) / DAY_MS) * DAY_MS,
    usd,
    turns,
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
      since: priced.length === 0 ? 0 : Math.min(...priced.map(({ day, hour }) => at(day, hour))),
      items: rows.map(({ t, m, d, usd }) => ({ t, m, d, usd })),
      byDay: rows.map(({ t, dayMs, usd }) => [t, dayMs, usd] as const),
      days: rows.map(({ t, dayMs, m, d, usd }) => [t, dayMs, m, d, usd] as const),
      missed: missed.map(({ day, turns }) => [thread(day), at(day, 0), "pi", turns] as const),
      counted: rows.map(({ d, turns, usd }) => [d, turns, usd] as const),
      ...(hasRecentStoppedTurns || missed.some(({ day }) => day >= "2026-11-22")
        ? { recentUncounted: 1 as const }
        : {}),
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

const CLAUDE_THEN_PI = {
  since: "2026-12-15",
  until: "2026-12-15",
  totalUsd: 26,
  peakDay: "2026-12-15",
  topModel: "Haiku 4.5",
  recentUsd: 26,
  recentMissed: true,
};

describe("Wrapped's spend period", () => {
  it("starts where a provider's turns began to be counted", () => {
    // One early Claude turn, then Pi: two turns stored without counts and one counted at $26.
    expect(
      spendOf([
        machine(
          "desk",
          [
            { day: "2026-10-01", model: "Opus 5.5", usd: 1 },
            { day: "2026-12-15", model: "Haiku 4.5", usd: 26 },
          ],
          [
            { day: "2026-11-06", turns: 1 },
            { day: "2026-11-25", turns: 1 },
          ],
        ),
      ]),
    ).toEqual(CLAUDE_THEN_PI);
    // The same turns with the counted Pi turn on another machine.
    expect(
      spendOf([
        machine(
          "desk",
          [{ day: "2026-10-01", model: "Opus 5.5", usd: 1 }],
          [
            { day: "2026-11-06", turns: 1 },
            { day: "2026-11-25", turns: 1 },
          ],
        ),
        machine("laptop", [{ day: "2026-12-15", model: "Haiku 4.5", usd: 26 }]),
      ]),
    ).toEqual(CLAUDE_THEN_PI);
    // A machine that only ran Pi before its turns were counted has nothing priced at all.
    expect(
      spendOf([
        machine("desk", [
          { day: "2026-10-01", model: "Opus 5.5", usd: 30, turns: 5 },
          { day: "2026-12-15", model: "Haiku 4.5", usd: 26 },
        ]),
        machine(
          "old",
          [],
          [
            { day: "2026-11-06", turns: 1 },
            { day: "2026-11-25", turns: 1 },
          ],
        ),
      ]),
    ).toEqual(CLAUDE_THEN_PI);
  });

  it("keeps the start when turns were stopped, and only marks the 30 days", () => {
    const priced = [
      { day: "2026-10-01", model: "Opus 5.5", usd: 0.5 },
      { day: "2026-12-10", model: "Opus 5.5", usd: 40 },
    ] as const;
    expect(spendOf([machine("desk", priced, [], true)])).toMatchObject({
      since: "2026-10-01",
      totalUsd: 40.5,
      recentUsd: 40,
      recentMissed: true,
    });
  });

  it("keeps a slide the whole year earned when the period that is left is short", () => {
    const histories = [
      machine("desk", [{ day: "2026-10-01", model: "Opus 5.5", usd: 25 }]),
      machine(
        "laptop",
        [{ day: "2026-12-14", model: "Haiku 4.5", usd: 10, turns: 10 }],
        [
          { day: "2026-10-15", turns: 50 },
          { day: "2026-11-06", turns: 50 },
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

  it("does not start a period that has under a dollar", () => {
    // 120 uncounted turns at $0.25 outweigh Claude's $25, but $0.25 is nothing to show.
    const histories = [
      machine(
        "desk",
        [
          { day: "2026-10-01", model: "Opus 5.5", usd: 25 },
          { day: "2026-12-15", model: "Haiku 4.5", usd: 0.25 },
        ],
        [{ day: "2026-11-06", turns: 120 }],
      ),
    ];
    expect(spendOf(histories)).toMatchObject({ since: "2026-10-01", totalUsd: 25.25 });
  });

  it("names a later start by its UTC day, like the peak", () => {
    const histories = [
      machine(
        "desk",
        [
          { day: "2026-10-01", model: "Opus 5.5", usd: 25 },
          { day: "2026-12-14", hour: 22, model: "Haiku 4.5", usd: 30 },
        ],
        [{ day: "2026-11-06", turns: 10 }],
      ),
    ];
    expect(spendOf(histories, "Asia/Tokyo")).toMatchObject({
      since: "2026-12-14",
      until: "2026-12-14",
      peakDay: "2026-12-14",
    });
  });

  it("tells every amount of the period it names, and ranks by all that was counted", () => {
    // Counted Claude in the compared days, before the day Pi began to be counted.
    const priced = [
      { day: "2026-10-01", model: "Opus 5.5", usd: 5 },
      { day: "2026-11-25", model: "Opus 5.5", usd: 300 },
      { day: "2026-12-15", model: "Haiku 4.5", usd: 250 },
    ] as const;
    const history = machine("desk", priced, [
      { day: "2026-12-01", turns: 1 },
      { day: "2026-12-02", turns: 1 },
    ]);
    const { spend } = buildWrappedReport([history], "UTC");
    expect(spendOf([history])).toEqual({
      since: "2026-12-15",
      until: "2026-12-15",
      totalUsd: 250,
      peakDay: "2026-12-15",
      topModel: "Haiku 4.5",
      recentUsd: 250,
      recentMissed: true,
    });
    // The dates stand where this sentence would.
    expect(spend?.contrast).toBeUndefined();
    expect(spend?.topPercent).toBe(
      buildWrappedReport([machine("desk", priced)], "UTC").spend?.topPercent,
    );
    const machines = wrappedMachines(
      [
        {
          environmentId: EnvironmentId.make("desk"),
          label: "Desk",
          kind: "desktop",
          history,
          usage: null,
          hasUnreadAgents: false,
        },
      ],
      spend?.startAt,
    );
    expect(machines?.t3Usd).toBe(250);
  });

  it("keeps the start when the uncounted turns were cheap", () => {
    // Claude at $40 a day beside Pi turns that would have cost $1 a day until they were counted.
    const days = ["2026-10-01", "2026-10-02", "2026-12-14", "2026-12-15"];
    const histories = [
      machine(
        "desk",
        [
          ...days.map((day) => ({ day, model: "Opus 5.5" as const, usd: 40 })),
          { day: "2026-12-16", model: "Haiku 4.5", usd: 1, turns: 20 },
        ],
        days.map((day) => ({ day, turns: 20 })),
      ),
    ];
    expect(spendOf(histories)).toMatchObject({
      since: "2026-10-01",
      totalUsd: 161,
      topModel: "Opus 5.5",
      recentMissed: true,
    });
  });
});
