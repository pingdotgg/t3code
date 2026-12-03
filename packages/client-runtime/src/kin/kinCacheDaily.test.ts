import type { KinCacheDailyResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { kinCacheDayBreakdown, kinCacheDayLine, previousKinDay } from "./kinCacheDaily.ts";

const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
const upkeep = { count: 0, failedOrWithoutUsage: 0, tokens, budgetUnits: 0, costUsd: 0 };
const figure = (patch: Partial<KinCacheDailyResult> = {}): KinCacheDailyResult => ({
  localDate: "2026-11-28",
  turns: 41,
  turnsWithoutUsage: 0,
  tokens,
  readShare: 0.9479,
  carried: 35,
  fresh: 6,
  freshByReason: { marked: 3, chat: 2, model: 1 },
  turnBudgetUnits: 0,
  turnCostUsd: 3.6,
  costPerTurnUsd: 0.0894,
  upkeep: { ...upkeep, count: 4, costUsd: 0.12, byKind: [] },
  ...patch,
});

describe("kinCacheDayLine", () => {
  it.each([
    {
      name: "a normal day",
      day: "yesterday" as const,
      figure: figure(),
      text: "Avalon Flow yesterday: 94% of input read from cache · about $0.089 a turn · 41 turns · 6 fresh starts (3 read outside content, 2 new chat, 1 model changed) · keeping the cache warm about $0.12",
    },
    {
      name: "no turns, nothing kept warm",
      day: "today" as const,
      figure: figure({
        turns: 0,
        carried: 0,
        fresh: 0,
        freshByReason: {},
        readShare: null,
        turnCostUsd: 0,
        costPerTurnUsd: null,
        upkeep: { ...upkeep, byKind: [] },
      }),
      text: "Avalon Flow today: no turns yet",
    },
    {
      name: "no turns, but the cache was kept warm",
      day: "yesterday" as const,
      figure: figure({
        turns: 0,
        carried: 0,
        fresh: 0,
        freshByReason: {},
        readShare: null,
        costPerTurnUsd: null,
        upkeep: { ...upkeep, count: 2, costUsd: 0.004, byKind: [] },
      }),
      text: "Avalon Flow yesterday: no turns · keeping the cache warm about $0.004",
    },
    {
      name: "a price missing: cost unavailable, the share still shown",
      day: "today" as const,
      figure: figure({
        turns: 1,
        carried: 1,
        fresh: 0,
        freshByReason: {},
        readShare: 0.99,
        turnCostUsd: null,
        costPerTurnUsd: null,
      }),
      text: "Avalon Flow today: 99% of input read from cache · cost per turn not available · 1 turn · no fresh starts · keeping the cache warm about $0.12",
    },
    {
      name: "turns without metered input: share unavailable, never 0%",
      day: "today" as const,
      figure: figure({ readShare: null, fresh: 0, freshByReason: {} }),
      text: "Avalon Flow today: cache share not available · about $0.089 a turn · 41 turns · no fresh starts · keeping the cache warm about $0.12",
    },
    {
      name: "an unknown reason code counts under other, and missing reasons are not recorded",
      day: "today" as const,
      figure: figure({ fresh: 5, freshByReason: { marked: 1, tomorrow_reason: 2, later: 1 } }),
      text: "Avalon Flow today: 94% of input read from cache · about $0.089 a turn · 41 turns · 5 fresh starts (3 other, 1 read outside content, 1 not recorded) · keeping the cache warm about $0.12",
    },
    {
      name: "more than three reasons fold into and N more",
      day: "today" as const,
      figure: figure({
        fresh: 12,
        freshByReason: { marked: 4, chat: 3, model: 2, tool_list: 1, lead: 1 },
      }),
      text: "Avalon Flow today: 94% of input read from cache · about $0.089 a turn · 41 turns · 12 fresh starts (4 read outside content, 3 new chat, 2 model changed, and 3 more) · keeping the cache warm about $0.12",
    },
    {
      name: "current reasons read in plain words, not as other",
      day: "today" as const,
      figure: figure({
        fresh: 15,
        freshByReason: { cold_large: 5, summary: 4, unseen: 3, changes: 2, no_file: 1 },
      }),
      text: "Avalon Flow today: 94% of input read from cache · about $0.089 a turn · 41 turns · 15 fresh starts (5 cheaper to start over after a pause, 4 started over from a summary, 3 earlier turn couldn't be checked, and 3 more) · keeping the cache warm about $0.12",
    },
    {
      name: "retired reason codes count under other without hiding the current reasons",
      day: "today" as const,
      figure: figure({
        fresh: 11,
        freshByReason: {
          expired: 1,
          boot: 1,
          lists: 1,
          budgets: 1,
          recipes: 1,
          zone: 1,
          index: 1,
          snapshot: 1,
          rules_overflow: 1,
          no_file: 1,
          other_chat: 1,
        },
      }),
      text: "Avalon Flow today: 94% of input read from cache · about $0.089 a turn · 41 turns · 11 fresh starts (9 other, 1 cross-chat or unverified context, 1 saved conversation missing) · keeping the cache warm about $0.12",
    },
    {
      name: "the first turn and owner room access changes have accurate reasons",
      day: "today" as const,
      figure: figure({ fresh: 6, freshByReason: { ended: 3, members: 2, thread: 1 } }),
      text: "Avalon Flow today: 94% of input read from cache · about $0.089 a turn · 41 turns · 6 fresh starts (3 no session to continue, 2 chat access changed, 1 chat not eligible to continue) · keeping the cache warm about $0.12",
    },
    {
      name: "upkeep with a null cost",
      day: "today" as const,
      figure: figure({
        costPerTurnUsd: null,
        upkeep: { ...upkeep, count: 3, costUsd: null, byKind: [] },
      }),
      text: "Avalon Flow today: 94% of input read from cache · cost per turn not available · 41 turns · 6 fresh starts (3 read outside content, 2 new chat, 1 model changed) · keeping the cache warm: cost not available",
    },
    {
      name: "a share just under the target is not rounded up to it, and cents stay cents",
      day: "today" as const,
      figure: figure({ readShare: 0.97996, costPerTurnUsd: 1.234, fresh: 0, freshByReason: {} }),
      text: "Avalon Flow today: 97% of input read from cache · about $1.23 a turn · 41 turns · no fresh starts · keeping the cache warm about $0.12",
    },
  ])("$name", ({ day, figure, text }) => {
    // Parts join with a no-break space before the dot, so a wrap never starts a line with it.
    expect(kinCacheDayLine(day, figure).text).toBe(text.replaceAll(" · ", "\u00a0· "));
  });
});

type Wake = NonNullable<KinCacheDailyResult["byWake"]>[number];
const wake = (kind: string, patch: Partial<Wake> = {}): Wake => ({
  kind,
  turns: 4,
  carried: 3,
  fresh: 1,
  postedNothing: 0,
  tokens: { input: 100, cacheRead: 900, cacheWrite: 0, output: 50 },
  costUsd: 0.2,
  ...patch,
});
const road = (kind: "helpers" | "dream", threads: number, costUsd: number | null) => ({
  kind,
  threads,
  tokens: { input: 300, cacheRead: 600, cacheWrite: 100, output: 20 },
  costUsd,
});

describe("kinCacheDayBreakdown", () => {
  it("lists each kind by cost, most expensive first, then the helpers and the nightly pass", () => {
    const day = figure({
      byWake: [
        wake("chat.message", { turns: 18, costUsd: 1.62, postedNothing: 2 }),
        wake("pulse.check_in", { turns: 0, costUsd: 0 }),
        wake("github.review", { turns: 3, costUsd: 2.1 }),
        wake("pulse.outside", { turns: 1, costUsd: 0.0004, postedNothing: 1 }),
        wake("deferral.due", {
          turns: 2,
          costUsd: null,
          tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        }),
      ],
      otherRoads: [road("helpers", 3, 0.95), road("dream", 0, 0), road("dream", 1, 1.4)],
    });
    expect(kinCacheDayBreakdown(day).map((row) => row.text)).toEqual(
      [
        "GitHub reviews: 3 turns · about $2.10 · 90% of input read from cache",
        "Chat messages: 18 turns · about $1.62 · 90% of input read from cache · 2 posted nothing",
        "Mail arrivals: 1 turn · under $0.001 · 90% of input read from cache · 1 posted nothing",
        "Reminders and follow-ups: 2 turns · cost not available · cache share not available",
        "Nightly memory pass: 1 run · about $1.40 · 60% of input read from cache",
        "Coding helpers: 3 runs · about $0.95 · 60% of input read from cache",
      ].map((text) => text.replaceAll(" · ", "\u00a0· ")),
    );
  });

  it("an unknown kind reads as other work, folded into one row and unpriced if any part is", () => {
    const rows = kinCacheDayBreakdown(
      figure({
        byWake: [
          wake("unknown", { turns: 1, costUsd: 0.1 }),
          wake("calendar.moved", { turns: 2, costUsd: 0.3, postedNothing: 2 }),
          wake("github", { turns: 1, costUsd: 0.05 }),
          wake("tomorrow", { turns: 1, costUsd: null }),
        ],
      }),
    );
    expect(rows.map((row) => row.text)).toEqual(
      [
        "Other GitHub events: 1 turn · about $0.05 · 90% of input read from cache",
        "Other work: 4 turns · cost not available · 90% of input read from cache · 2 posted nothing",
      ].map((text) => text.replaceAll(" · ", "\u00a0· ")),
    );
  });

  it("a kind billed for runs that never completed still shows its cost", () => {
    const rows = kinCacheDayBreakdown(
      figure({
        byWake: [
          // One GitHub review that failed after it was metered: no completed turn, real spend.
          wake("github.review", { turns: 0, costUsd: 0.0122 }),
          wake("pulse.check_in", {
            turns: 0,
            costUsd: 0,
            tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
          }),
          wake("deferral.due", { turns: 0, costUsd: null }),
        ],
        otherRoads: [road("helpers", 0, 0.31)],
      }),
    );
    expect(rows.map((row) => row.label)).toEqual([
      "GitHub reviews",
      "Reminders and follow-ups",
      "Coding helpers",
    ]);
    expect(rows[0]?.body).toContain("0 turns");
    expect(rows[0]?.body).toContain("$0.01");
    expect(rows[1]?.body).toContain("cost not available");
  });

  it("a server without the split, or a day with nothing in it, adds nothing and keeps the line", () => {
    const quiet = figure({
      byWake: [
        wake("chat.message", {
          turns: 0,
          costUsd: 0,
          tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        }),
      ],
      otherRoads: [road("helpers", 0, 0), road("dream", 0, 0)],
    });
    expect(kinCacheDayBreakdown(figure())).toEqual([]);
    expect(kinCacheDayBreakdown(quiet)).toEqual([]);
    expect(kinCacheDayLine("today", quiet)).toEqual(kinCacheDayLine("today", figure()));
  });
});

describe("previousKinDay", () => {
  it.each([
    ["2026-11-29", "2026-11-28"],
    ["2026-03-01", "2026-02-28"],
    ["2028-03-01", "2028-02-29"],
    ["2027-01-01", "2026-12-31"],
  ])("%s → %s", (day, previous) => {
    expect(previousKinDay(day)).toBe(previous);
  });
});
