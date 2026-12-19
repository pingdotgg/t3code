import type {
  BotTokenUsage,
  BotTokenUsageItem,
  BotTokenUsageRunningTurn,
  BotTokenUsageSource,
  BotTokenUsageWindow,
  UsageTokenTotals,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const BOT_TOKEN_USAGE_SOURCES = ["main", "routine", "delegation"] as const;
export const BOT_TOKEN_USAGE_WINDOWS = ["24h", "7d", "30d"] as const;
export const DEFAULT_BOT_TOKEN_USAGE_WINDOW: BotTokenUsageWindow = "24h";
/** Unviewed threads persist running counts at most every 10 s, so polling faster finds nothing new. */
export const BOT_TOKEN_USAGE_POLL_MS = 10_000;
/** While nothing runs, a shown report still reads again so old work leaves the rolling window. */
export const BOT_TOKEN_USAGE_IDLE_POLL_MS = 5 * 60_000;

export interface BotRunActivity {
  readonly active: boolean;
  /** When the thread's latest run ended, in epoch milliseconds. */
  readonly endedAtMs: number | null;
}

/**
 * The bot's and its delegated threads' runs, as a query revision: it changes when one starts or
 * ends. `active` says a poll should also read the counts running turns report meanwhile.
 */
export function botTokenUsageActivity(threads: ReadonlyArray<BotRunActivity>) {
  let latestEnd = 0;
  let activeRuns = 0;
  for (const thread of threads) {
    if (thread.active) activeRuns += 1;
    latestEnd = Math.max(latestEnd, thread.endedAtMs ?? 0);
  }
  return { revision: `${latestEnd}:${activeRuns}`, active: activeRuns > 0 };
}

const EMPTY_TOTALS: UsageTokenTotals = {
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

/** Reasoning is part of output, so it is not added again. */
export const tokenTotal = (totals: UsageTokenTotals) =>
  totals.uncachedInputTokens +
  totals.cachedInputTokens +
  totals.cacheCreationTokens +
  totals.outputTokens;

/** Other requests of the same agent, such as compaction and subagents. They have no cache split. */
export const otherRequestTokens = (item: BotTokenUsageItem) =>
  item.otherTokens === null ? 0 : item.otherTokens.inputTokens + item.otherTokens.outputTokens;

/** A settled item's tokens, other requests included. */
export const itemTokenTotal = (item: BotTokenUsageItem) =>
  tokenTotal(item.totals) + otherRequestTokens(item);

const addTotals = (left: UsageTokenTotals, right: UsageTokenTotals): UsageTokenTotals => ({
  uncachedInputTokens: left.uncachedInputTokens + right.uncachedInputTokens,
  cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
  cacheCreationTokens: left.cacheCreationTokens + right.cacheCreationTokens,
  outputTokens: left.outputTokens + right.outputTokens,
  reasoningTokens: left.reasoningTokens + right.reasoningTokens,
});

const addCost = (left: number | null, right: number | null) =>
  left === null ? right : right === null ? left : left + right;

export interface BotTokenUsageTally {
  readonly totals: UsageTokenTotals;
  /** Never priced, since they have no cache split. */
  readonly otherTokens: number;
  /** `totals` and `otherTokens` together. */
  readonly tokens: number;
  /** Null when nothing in it could be priced. */
  readonly costUsd: number | null;
  readonly cacheWriteReported: boolean;
  readonly unpricedTurns: number;
  readonly unmeasuredTurns: number;
  readonly runs: number;
}

const tally = (items: ReadonlyArray<BotTokenUsageItem>): BotTokenUsageTally =>
  items.reduce<BotTokenUsageTally>(
    (sum, item) => ({
      totals: addTotals(sum.totals, item.totals),
      otherTokens: sum.otherTokens + otherRequestTokens(item),
      tokens: sum.tokens + itemTokenTotal(item),
      costUsd: addCost(sum.costUsd, item.costUsd),
      cacheWriteReported: sum.cacheWriteReported || item.cacheWriteReported,
      unpricedTurns: sum.unpricedTurns + item.unpricedTurns,
      unmeasuredTurns: sum.unmeasuredTurns + item.unmeasuredTurns,
      runs: sum.runs + item.runs,
    }),
    {
      totals: EMPTY_TOTALS,
      otherTokens: 0,
      tokens: 0,
      costUsd: null,
      cacheWriteReported: false,
      unpricedTurns: 0,
      unmeasuredTurns: 0,
      runs: 0,
    },
  );

export interface BotTokenUsageGroup extends BotTokenUsageTally {
  readonly source: BotTokenUsageSource;
  /** The most tokens first. */
  readonly items: ReadonlyArray<BotTokenUsageItem>;
}

export interface BotTokenUsageRunningEntry extends BotTokenUsageRunningTurn {
  readonly item: BotTokenUsageItem;
}

export interface BotTokenUsageSummary extends BotTokenUsageTally {
  readonly groups: ReadonlyArray<BotTokenUsageGroup>;
  readonly running: ReadonlyArray<BotTokenUsageRunningEntry>;
  /** Settled tokens and cost plus what running turns reported so far: main asked for, the rest on its own. */
  readonly live: { readonly asked: number; readonly own: number; readonly costUsd: number | null };
}

const byTokens = (left: BotTokenUsageItem, right: BotTokenUsageItem) =>
  itemTokenTotal(right) - itemTokenTotal(left) || (right.costUsd ?? 0) - (left.costUsd ?? 0);

/** Every item, the most tokens first. */
export const botTokenUsageItemsByTokens = (usage: BotTokenUsage) => [...usage.items].sort(byTokens);

export function summarizeBotTokenUsage(usage: BotTokenUsage): BotTokenUsageSummary {
  const groups = BOT_TOKEN_USAGE_SOURCES.map((source) => {
    const items = usage.items.filter((item) => item.source === source).sort(byTokens);
    return { source, items, ...tally(items) };
  });
  const running = usage.items.flatMap((item) => item.running.map((turn) => ({ ...turn, item })));
  const live: { asked: number; own: number; costUsd: number | null } = {
    asked: 0,
    own: 0,
    costUsd: null,
  };
  for (const item of usage.items) {
    let tokens = itemTokenTotal(item);
    live.costUsd = addCost(live.costUsd, item.costUsd);
    for (const turn of item.running) {
      if (turn.totals !== null) tokens += tokenTotal(turn.totals);
      live.costUsd = addCost(live.costUsd, turn.costUsd);
    }
    if (item.source === "main") live.asked += tokens;
    else live.own += tokens;
  }
  return { groups, running, live, ...tally(usage.items) };
}

export interface BotTokenUsageBar {
  /** UTC hour start, or the local day (`YYYY-MM-DD`) for windows longer than a day. */
  readonly key: string;
  readonly main: number;
  readonly routine: number;
  readonly delegation: number;
}

const HOUR_MS = 3_600_000;
const dayFormatters = new Map<string, Intl.DateTimeFormat>();
const localDay = (epochMs: number, timeZone: string) => {
  let formatter = dayFormatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayFormatters.set(timeZone, formatter);
  }
  return formatter.format(epochMs);
};

/**
 * One bar per hour for the last day, otherwise one per local day, oldest first and without gaps.
 * Days follow `timeZone`, so a day across a DST change still holds its 23 or 25 hours.
 */
export function botTokenUsageBars(usage: BotTokenUsage, timeZone: string): BotTokenUsageBar[] {
  const hourly = usage.window === "24h";
  const keyOf = (epochMs: number) => {
    const hourMs = Math.floor(epochMs / HOUR_MS) * HOUR_MS;
    return hourly ? DateTime.formatIso(DateTime.makeUnsafe(hourMs)) : localDay(hourMs, timeZone);
  };
  const bars = new Map<string, { main: number; routine: number; delegation: number }>();
  const readMs = Date.parse(usage.readAt);
  for (let at = Date.parse(usage.since); at <= readMs + HOUR_MS - 1; at += HOUR_MS) {
    const key = keyOf(Math.min(at, readMs));
    if (!bars.has(key)) bars.set(key, { main: 0, routine: 0, delegation: 0 });
  }
  for (const hour of usage.hours) {
    const bar = bars.get(keyOf(Date.parse(hour.hourStart)));
    if (bar === undefined) continue;
    bar.main += hour.main;
    bar.routine += hour.routine;
    bar.delegation += hour.delegation;
  }
  return [...bars].map(([key, bar]) => ({ key, ...bar }));
}
