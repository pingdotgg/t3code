import type {
  BotPeerWorkSnapshot,
  BotTokenUsage,
  BotTokenUsageHour,
  BotTokenUsageItem,
  BotTokenUsageRemoteDelegation,
  BotTokenUsageRunningTurn,
  BotTokenUsageSource,
  BotTokenUsageWindow,
  EnvironmentId,
  UsageTokenTotals,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const BOT_TOKEN_USAGE_SOURCES = ["main", "routine", "delegation"] as const;
export const BOT_TOKEN_USAGE_WINDOWS = ["24h", "7d", "30d"] as const;
export const DEFAULT_BOT_TOKEN_USAGE_WINDOW: BotTokenUsageWindow = "24h";
const WINDOW_HOURS: Record<BotTokenUsageWindow, number> = {
  "24h": 24,
  "7d": 7 * 24,
  "30d": 30 * 24,
};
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
export function botTokenUsageBars(
  usage: Pick<BotTokenUsage, "window" | "since" | "readAt" | "hours">,
  timeZone: string,
): BotTokenUsageBar[] {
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

export interface BotMachineTokenUsageInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly usage: BotTokenUsage;
  /** True when the usage came from a synced snapshot while the machine is offline. */
  readonly offline?: boolean;
  /** When the offline snapshot was captured, if `offline` is true. */
  readonly snapshotAt?: string | null;
}

export interface BotMachineTokenUsageItem extends BotTokenUsageItem {
  /** Unique across machines: `${environmentId}:${key}`. */
  readonly machineKey: string;
  readonly environmentId: EnvironmentId;
  readonly machineLabel: string;
  readonly offline: boolean;
}

export interface BotMachineTokenUsageGroup extends BotTokenUsageTally {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly offline: boolean;
  readonly snapshotAt: string | null;
  readonly runningCount: number;
  /** The machine's items, most tokens first. */
  readonly items: ReadonlyArray<BotMachineTokenUsageItem>;
}

export interface BotMachineTokenUsageSourceGroup extends BotTokenUsageTally {
  readonly source: BotTokenUsageSource;
  /** The most tokens first. */
  readonly items: ReadonlyArray<BotMachineTokenUsageItem>;
}

export interface BotMachineTokenUsageRunningEntry extends BotTokenUsageRunningTurn {
  readonly item: BotMachineTokenUsageItem;
  readonly environmentId: EnvironmentId;
  readonly machineLabel: string;
}

export interface MergedBotTokenUsage extends BotTokenUsageTally {
  readonly window: BotTokenUsageWindow;
  readonly since: string;
  readonly readAt: string;
  readonly items: ReadonlyArray<BotMachineTokenUsageItem>;
  readonly hours: ReadonlyArray<BotTokenUsageHour>;
  readonly remoteDelegations: ReadonlyArray<BotTokenUsageRemoteDelegation>;
  readonly pricing: BotTokenUsage["pricing"];
  readonly groups: ReadonlyArray<BotMachineTokenUsageSourceGroup>;
  readonly machines: ReadonlyArray<BotMachineTokenUsageGroup>;
  readonly running: ReadonlyArray<BotMachineTokenUsageRunningEntry>;
  readonly live: {
    readonly asked: number;
    readonly own: number;
    readonly costUsd: number | null;
  };
  /** True when more than one paired machine contributed to the unfiltered source set. */
  readonly multiMachine: boolean;
}

const byMachineItemTokens = (left: BotMachineTokenUsageItem, right: BotMachineTokenUsageItem) =>
  itemTokenTotal(right) - itemTokenTotal(left) ||
  (right.costUsd ?? 0) - (left.costUsd ?? 0) ||
  left.machineKey.localeCompare(right.machineKey);

const itemHasActivity = (item: BotTokenUsageItem) =>
  itemTokenTotal(item) > 0 || item.running.length > 0 || item.unmeasuredTurns > 0;

/**
 * Merges token usage across one or more paired bot machines, optionally filtered to a single
 * machine. Anchors rolling window bounds to the latest live read so an older offline snapshot
 * never stretches the chart past the selected window.
 */
export function mergeBotTokenUsages(
  sources: ReadonlyArray<BotMachineTokenUsageInput>,
  machineFilter: EnvironmentId | "all" = "all",
): MergedBotTokenUsage | null {
  const filtered =
    machineFilter === "all"
      ? sources
      : sources.filter((source) => source.environmentId === machineFilter);
  if (filtered.length === 0) return null;

  const window = filtered[0]!.usage.window;
  const liveSources = filtered.filter((source) => source.offline !== true);
  const anchorSources = liveSources.length > 0 ? liveSources : filtered;
  const latestSource = anchorSources.reduce((best, current) =>
    Date.parse(current.usage.readAt) > Date.parse(best.usage.readAt) ? current : best,
  );
  const readAt = latestSource.usage.readAt;
  const since =
    filtered.length === 1 && filtered[0]!.offline !== true
      ? filtered[0]!.usage.since
      : DateTime.formatIso(
          DateTime.subtract(DateTime.makeUnsafe(Date.parse(readAt)), {
            hours: WINDOW_HOURS[window],
          }),
        );

  const allItems: BotMachineTokenUsageItem[] = [];
  const coveredDelegationKeys = new Set<string>();
  const machines: BotMachineTokenUsageGroup[] = [];

  for (const source of filtered) {
    const offline = source.offline === true;
    const taggedItems: BotMachineTokenUsageItem[] = source.usage.items.map((item) => {
      if (item.source === "delegation" && item.threadId !== null) {
        coveredDelegationKeys.add(`${source.environmentId}:${item.threadId}`);
      }
      return {
        ...item,
        machineKey: `${source.environmentId}:${item.key}`,
        environmentId: source.environmentId,
        machineLabel: source.label,
        offline,
      };
    });
    allItems.push(...taggedItems);
    const machineItems = [...taggedItems].sort(byMachineItemTokens);
    const runningCount = machineItems.reduce((sum, item) => sum + item.running.length, 0);
    machines.push({
      environmentId: source.environmentId,
      label: source.label,
      offline,
      snapshotAt: offline ? (source.snapshotAt ?? source.usage.readAt) : null,
      runningCount,
      items: machineItems,
      ...tally(machineItems),
    });
  }

  machines.sort(
    (left, right) =>
      right.tokens - left.tokens ||
      right.runningCount - left.runningCount ||
      left.label.localeCompare(right.label),
  );

  // Drop idle placeholder `main` rows from standby machines when another machine has main activity.
  const mainItems = allItems.filter((item) => item.source === "main");
  const anyActiveMain = mainItems.some(itemHasActivity);
  const visibleItems = allItems.filter(
    (item) =>
      item.source !== "main" || filtered.length === 1 || !anyActiveMain || itemHasActivity(item),
  );

  const groups: BotMachineTokenUsageSourceGroup[] = BOT_TOKEN_USAGE_SOURCES.map((source) => {
    const items = visibleItems.filter((item) => item.source === source).sort(byMachineItemTokens);
    return { source, items, ...tally(items) };
  });

  const running: BotMachineTokenUsageRunningEntry[] = allItems.flatMap((item) =>
    item.running.map((turn) => ({
      ...turn,
      item,
      environmentId: item.environmentId,
      machineLabel: item.machineLabel,
    })),
  );

  const live: { asked: number; own: number; costUsd: number | null } = {
    asked: 0,
    own: 0,
    costUsd: null,
  };
  for (const item of allItems) {
    let tokens = itemTokenTotal(item);
    live.costUsd = addCost(live.costUsd, item.costUsd);
    for (const turn of item.running) {
      if (turn.totals !== null) tokens += tokenTotal(turn.totals);
      live.costUsd = addCost(live.costUsd, turn.costUsd);
    }
    if (item.source === "main") live.asked += tokens;
    else live.own += tokens;
  }

  const hoursMap = new Map<string, { main: number; routine: number; delegation: number }>();
  for (const source of filtered) {
    for (const hour of source.usage.hours) {
      const existing = hoursMap.get(hour.hourStart);
      if (existing === undefined) {
        hoursMap.set(hour.hourStart, {
          main: hour.main,
          routine: hour.routine,
          delegation: hour.delegation,
        });
      } else {
        existing.main += hour.main;
        existing.routine += hour.routine;
        existing.delegation += hour.delegation;
      }
    }
  }
  const hours: BotTokenUsageHour[] = [...hoursMap]
    .map(([hourStart, counts]) => ({ hourStart, ...counts }))
    .sort((left, right) => left.hourStart.localeCompare(right.hourStart));

  const seenRemote = new Set<string>();
  const remoteDelegations: BotTokenUsageRemoteDelegation[] = [];
  for (const source of filtered) {
    for (const remote of source.usage.remoteDelegations) {
      const key = `${remote.environmentId}:${remote.threadId}`;
      if (coveredDelegationKeys.has(key) || seenRemote.has(key)) continue;
      seenRemote.add(key);
      remoteDelegations.push(remote);
    }
  }

  const pricing: BotTokenUsage["pricing"] = filtered.some(
    (source) => source.usage.pricing === "unavailable",
  )
    ? "unavailable"
    : filtered.some((source) => source.usage.pricing === "cached")
      ? "cached"
      : "fresh";

  return {
    window,
    since,
    readAt,
    items: [...visibleItems].sort(byMachineItemTokens),
    hours,
    remoteDelegations,
    pricing,
    groups,
    machines,
    running,
    live,
    multiMachine: sources.length > 1,
    ...tally(allItems),
  };
}

/**
 * Reconstructs a rolling-window `BotTokenUsage` report from a peer's synced finished-turn buckets
 * so offline machines keep contributing accurate 24h / 7d / 30d counts without replicating threads.
 */
export function botTokenUsageFromPeerSnapshot(
  snapshot: BotPeerWorkSnapshot,
  window: BotTokenUsageWindow,
  nowIso: string,
): BotTokenUsage {
  const parsedNowMs = Date.parse(nowIso);
  const parsedCapturedMs = Date.parse(snapshot.capturedAt);
  const nowMs = Number.isFinite(parsedNowMs)
    ? parsedNowMs
    : Number.isFinite(parsedCapturedMs)
      ? parsedCapturedMs
      : 0;
  const effectiveNowIso = Number.isFinite(parsedNowMs) ? nowIso : snapshot.capturedAt;
  const sinceMs = nowMs - WINDOW_HOURS[window] * HOUR_MS;
  const sinceHourMs = Math.floor(sinceMs / HOUR_MS) * HOUR_MS;
  const since = DateTime.formatIso(DateTime.makeUnsafe(sinceMs));

  const metaByKey = new Map(snapshot.tokenItems.map((meta) => [meta.key, meta]));

  interface MutableOfflineItem {
    readonly key: string;
    readonly source: BotTokenUsageSource;
    readonly title: string | null;
    readonly threadId: BotTokenUsageItem["threadId"];
    readonly status: string | null;
    readonly model: string | null;
    runs: number;
    totals: UsageTokenTotals;
    cacheWriteReported: boolean;
    costUsd: number | null;
    unpricedTurns: number;
    unmeasuredTurns: number;
    otherTokens: { inputTokens: number; outputTokens: number } | null;
    lastActivityAt: string | null;
  }

  const itemsMap = new Map<string, MutableOfflineItem>();
  const ensureItem = (key: string, source: BotTokenUsageSource): MutableOfflineItem => {
    let entry = itemsMap.get(key);
    if (entry === undefined) {
      const meta = metaByKey.get(key);
      entry = {
        key,
        source: meta?.source ?? source,
        title: meta?.title ?? null,
        threadId: meta?.threadId ?? null,
        status: meta?.status ?? null,
        model: meta?.model ?? null,
        runs: 0,
        totals: EMPTY_TOTALS,
        cacheWriteReported: false,
        costUsd: null,
        unpricedTurns: 0,
        unmeasuredTurns: 0,
        otherTokens: null,
        lastActivityAt: null,
      };
      itemsMap.set(key, entry);
    }
    return entry;
  };
  ensureItem("main", "main");

  const hoursMap = new Map<string, { main: number; routine: number; delegation: number }>();

  for (const bucket of snapshot.tokenBuckets) {
    const bucketMs = Date.parse(bucket.hourStart);
    if (!Number.isFinite(bucketMs) || bucketMs < sinceHourMs || bucketMs > nowMs) continue;
    const item = ensureItem(bucket.itemKey, bucket.source);
    item.runs += bucket.runs;
    item.totals = addTotals(item.totals, bucket.totals);
    item.cacheWriteReported = item.cacheWriteReported || bucket.cacheWriteReported;
    item.costUsd = addCost(item.costUsd, bucket.costUsd);
    item.unpricedTurns += bucket.unpricedTurns;
    item.unmeasuredTurns += bucket.unmeasuredTurns;
    if (bucket.otherTokens !== null) {
      item.otherTokens = {
        inputTokens: (item.otherTokens?.inputTokens ?? 0) + bucket.otherTokens.inputTokens,
        outputTokens: (item.otherTokens?.outputTokens ?? 0) + bucket.otherTokens.outputTokens,
      };
    }
    const metaLast = metaByKey.get(bucket.itemKey)?.lastActivityAt ?? null;
    const candidateActivity =
      metaLast !== null && Date.parse(metaLast) >= sinceHourMs && Date.parse(metaLast) <= nowMs
        ? metaLast
        : bucket.hourStart;
    if (item.lastActivityAt === null || candidateActivity > item.lastActivityAt) {
      item.lastActivityAt = candidateActivity;
    }

    const otherCount =
      bucket.otherTokens === null
        ? 0
        : bucket.otherTokens.inputTokens + bucket.otherTokens.outputTokens;
    const hourTokens = tokenTotal(bucket.totals) + otherCount;
    if (hourTokens > 0) {
      let hour = hoursMap.get(bucket.hourStart);
      if (hour === undefined) {
        hour = { main: 0, routine: 0, delegation: 0 };
        hoursMap.set(bucket.hourStart, hour);
      }
      hour[bucket.source] += hourTokens;
    }
  }

  const items: BotTokenUsageItem[] = [...itemsMap.values()]
    .map((entry) => ({
      key: entry.key,
      source: entry.source,
      title: entry.title,
      threadId: entry.threadId,
      status: entry.status,
      model: entry.model,
      runs: entry.runs,
      totals: entry.totals,
      cacheWriteReported: entry.cacheWriteReported,
      costUsd: entry.costUsd,
      unpricedTurns: entry.unpricedTurns,
      unmeasuredTurns: entry.unmeasuredTurns,
      otherTokens: entry.otherTokens,
      lastActivityAt: entry.lastActivityAt,
      running: [],
    }))
    .sort((left, right) =>
      left.key === "main"
        ? -1
        : right.key === "main"
          ? 1
          : (right.lastActivityAt ?? "").localeCompare(left.lastActivityAt ?? "") ||
            left.key.localeCompare(right.key),
    );

  const hours: BotTokenUsageHour[] = [...hoursMap]
    .map(([hourStart, counts]) => ({ hourStart, ...counts }))
    .sort((left, right) => left.hourStart.localeCompare(right.hourStart));

  return {
    window,
    since,
    readAt: effectiveNowIso,
    items,
    hours,
    remoteDelegations: [],
    pricing: snapshot.pricing,
  };
}

export interface BotTokenUsageMachineOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly offline: boolean;
  readonly snapshotAt: string | null;
}

export interface BotTokenUsageMachineFailure {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly error: string;
}

export interface BotPeerTokenUsageEntry<E = unknown> {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly supported: boolean;
  readonly active: boolean;
  readonly waiting: boolean;
  readonly data: BotTokenUsage | null;
  readonly failure: { readonly _tag: "some"; readonly error: E } | null;
}

export interface AssembledPairedBotTokenUsage {
  readonly supported: boolean;
  readonly active: boolean;
  readonly isPending: boolean;
  readonly effectiveNowIso: string;
  readonly sources: ReadonlyArray<BotMachineTokenUsageInput>;
  readonly machines: ReadonlyArray<BotTokenUsageMachineOption>;
  readonly failures: ReadonlyArray<BotTokenUsageMachineFailure>;
}

/**
 * Combines live per-machine token usage reads with synced offline peer snapshots so connected
 * hosts use live counts, disconnected or failing hosts fall back to cached finished-turn buckets,
 * and every machine shares one live-anchored rolling window.
 */
export function assemblePairedBotTokenUsage<E>(input: {
  readonly entries: ReadonlyArray<BotPeerTokenUsageEntry<E>>;
  readonly peerWorkSnapshots: ReadonlyArray<BotPeerWorkSnapshot>;
  readonly usageWindow: BotTokenUsageWindow;
  readonly fallbackNowIso: string;
  readonly formatError: (error: E) => string;
}): AssembledPairedBotTokenUsage {
  const cachedByEnv = new Map(
    input.peerWorkSnapshots.map((snapshot) => [snapshot.sourceEnvironmentId, snapshot]),
  );
  const supported =
    input.entries.some((entry) => entry.supported) || input.peerWorkSnapshots.length > 0;
  const active = input.entries.some((entry) => entry.active);
  const isPending = input.entries.some((entry) => entry.connected && entry.waiting);

  // Anchor offline rolling-window slicing to the latest live read when available so all machines share one window.
  let latestLiveReadAt: string | null = null;
  for (const entry of input.entries) {
    if (!entry.connected || !entry.supported || entry.data === null) continue;
    if (latestLiveReadAt === null || Date.parse(entry.data.readAt) > Date.parse(latestLiveReadAt)) {
      latestLiveReadAt = entry.data.readAt;
    }
  }
  const effectiveNowIso = latestLiveReadAt ?? input.fallbackNowIso;

  const sources: BotMachineTokenUsageInput[] = [];
  const machines: BotTokenUsageMachineOption[] = [];
  const failures: BotTokenUsageMachineFailure[] = [];
  const coveredEnvs = new Set<EnvironmentId>();

  for (const entry of input.entries) {
    const cached = cachedByEnv.get(entry.environmentId);
    const data = entry.data;
    if (entry.connected && entry.supported) {
      coveredEnvs.add(entry.environmentId);
      machines.push({
        environmentId: entry.environmentId,
        label: entry.label,
        offline: false,
        snapshotAt: null,
      });
      if (data !== null) {
        sources.push({
          environmentId: entry.environmentId,
          label: entry.label,
          usage: data,
          offline: false,
          snapshotAt: null,
        });
      } else if (cached !== undefined) {
        sources.push({
          environmentId: entry.environmentId,
          label: entry.label,
          usage: botTokenUsageFromPeerSnapshot(cached, input.usageWindow, effectiveNowIso),
          offline: true,
          snapshotAt: cached.capturedAt,
        });
      } else if (entry.failure !== null) {
        failures.push({
          environmentId: entry.environmentId,
          label: entry.label,
          error: input.formatError(entry.failure.error),
        });
      }
      continue;
    }

    if (cached !== undefined) {
      coveredEnvs.add(entry.environmentId);
      const label = entry.label || cached.sourceMachineLabel || entry.environmentId;
      machines.push({
        environmentId: entry.environmentId,
        label,
        offline: true,
        snapshotAt: cached.capturedAt,
      });
      sources.push({
        environmentId: entry.environmentId,
        label,
        usage: botTokenUsageFromPeerSnapshot(cached, input.usageWindow, effectiveNowIso),
        offline: true,
        snapshotAt: cached.capturedAt,
      });
    } else if (entry.supported && data !== null) {
      coveredEnvs.add(entry.environmentId);
      machines.push({
        environmentId: entry.environmentId,
        label: entry.label,
        offline: true,
        snapshotAt: data.readAt,
      });
      sources.push({
        environmentId: entry.environmentId,
        label: entry.label,
        usage: {
          ...data,
          items: data.items.map((item) => ({ ...item, running: [] })),
        },
        offline: true,
        snapshotAt: data.readAt,
      });
    }
  }

  for (const cached of input.peerWorkSnapshots) {
    if (coveredEnvs.has(cached.sourceEnvironmentId)) continue;
    const label = cached.sourceMachineLabel ?? cached.sourceEnvironmentId;
    machines.push({
      environmentId: cached.sourceEnvironmentId,
      label,
      offline: true,
      snapshotAt: cached.capturedAt,
    });
    sources.push({
      environmentId: cached.sourceEnvironmentId,
      label,
      usage: botTokenUsageFromPeerSnapshot(cached, input.usageWindow, effectiveNowIso),
      offline: true,
      snapshotAt: cached.capturedAt,
    });
  }

  return {
    supported,
    active,
    isPending,
    effectiveNowIso,
    sources,
    machines,
    failures,
  };
}
