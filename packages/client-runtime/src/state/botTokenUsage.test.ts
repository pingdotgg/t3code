import { ThreadId, type BotTokenUsage, type BotTokenUsageItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { botTokenUsageBars, summarizeBotTokenUsage } from "./botTokenUsage.ts";

const totals = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
  uncachedInputTokens: input,
  cachedInputTokens: cacheRead,
  cacheCreationTokens: cacheWrite,
  outputTokens: output,
  reasoningTokens: 0,
});

const item = (overrides: Partial<BotTokenUsageItem> & Pick<BotTokenUsageItem, "key" | "source">) =>
  ({
    title: null,
    threadId: null,
    status: null,
    model: null,
    runs: 1,
    totals: totals(0, 0, 0, 0),
    cacheWriteReported: true,
    costUsd: null,
    unpricedTurns: 0,
    unmeasuredTurns: 0,
    otherTokens: null,
    lastActivityAt: null,
    running: [],
    ...overrides,
  }) satisfies BotTokenUsageItem;

const usage = (overrides: Partial<BotTokenUsage>): BotTokenUsage => ({
  window: "24h",
  since: "2026-12-18T21:30:00.000Z",
  readAt: "2026-12-19T21:30:00.000Z",
  items: [],
  hours: [],
  remoteDelegations: [],
  pricing: "fresh",
  ...overrides,
});

describe("summarizeBotTokenUsage", () => {
  it("splits what the user asked for from the bot's own work, running counts and other requests included", () => {
    const summary = summarizeBotTokenUsage(
      usage({
        items: [
          item({
            key: "main",
            source: "main",
            totals: totals(10, 100, 5, 20),
            costUsd: 1.5,
            otherTokens: { inputTokens: 7, outputTokens: 3 },
          }),
          item({ key: "routine:a", source: "routine", totals: totals(1, 10, 0, 2), costUsd: null }),
          item({
            key: "delegation:b",
            source: "delegation",
            totals: totals(5, 50, 5, 10),
            costUsd: 0.5,
            running: [
              {
                threadId: ThreadId.make("thread:b"),
                startedAt: "2026-12-19T21:00:00.000Z",
                totals: totals(1, 2, 3, 4),
                costUsd: 0.25,
                contextTokens: 9,
              },
            ],
          }),
        ],
      }),
    );
    expect(summary.live).toEqual({ asked: 135 + 10, own: 13 + 70 + 10, costUsd: 2.25 });
    expect(summary.tokens).toBe(135 + 10 + 13 + 70);
    expect(summary.otherTokens).toBe(10);
    expect(summary.costUsd).toBe(2);
    expect(summary.groups.map((group) => [group.source, group.costUsd])).toEqual([
      ["main", 1.5],
      ["routine", null],
      ["delegation", 0.5],
    ]);
    expect(summary.running).toHaveLength(1);
  });
});

describe("botTokenUsageBars", () => {
  it("folds the 25-hour day DST ends on into one local day", () => {
    const bars = botTokenUsageBars(
      usage({
        window: "7d",
        since: "2026-10-30T12:00:00.000Z",
        readAt: "2026-11-06T12:00:00.000Z",
        hours: [
          { hourStart: "2026-11-01T04:00:00.000Z", main: 1, routine: 0, delegation: 0 },
          { hourStart: "2026-11-02T04:00:00.000Z", main: 0, routine: 2, delegation: 0 },
          { hourStart: "2026-11-02T05:00:00.000Z", main: 0, routine: 0, delegation: 3 },
        ],
      }),
      "America/New_York",
    );
    expect(bars.map((bar) => bar.key)).toEqual([
      "2026-10-30",
      "2026-10-31",
      "2026-11-01",
      "2026-11-02",
      "2026-11-03",
      "2026-11-04",
      "2026-11-05",
      "2026-11-06",
    ]);
    expect(bars.find((bar) => bar.key === "2026-11-01")).toMatchObject({ main: 1, routine: 2 });
    expect(bars.find((bar) => bar.key === "2026-11-02")).toMatchObject({ delegation: 3 });
  });

  it("keeps the partial first and last hours of a rolling day", () => {
    const bars = botTokenUsageBars(
      usage({
        hours: [{ hourStart: "2026-12-18T21:00:00.000Z", main: 4, routine: 0, delegation: 0 }],
      }),
      "UTC",
    );
    expect(bars).toHaveLength(25);
    expect(bars[0]).toMatchObject({ key: "2026-12-18T21:00:00.000Z", main: 4 });
    expect(bars.at(-1)?.key).toBe("2026-12-19T21:00:00.000Z");
  });
});
