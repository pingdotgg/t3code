import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  GroupMetricsReport,
  GroupModelMetric,
  GroupSubscriptionShare,
  GroupThreadMetric,
  GroupTokenTotals,
  GroupUsageMetric,
  QuotaPoolPace,
} from "@t3tools/contracts/usage";
import {
  classifyQuotaPoolKey,
  computePoolPace,
  evaluateGroupQuota,
  reconcileGroupTotals,
  type GroupQuotaEvaluation,
  type GroupQuotaKind,
  type GroupQuotaStatus,
} from "@t3tools/shared/groupMetrics";
import {
  computeSubscriptionWindowCost,
  resolveSubscriptionMonthlyPriceUsd,
} from "@t3tools/shared/usageQuotaEfficiency";
import { type M, mSource, msg } from "gt-react";

import {
  groupRuleKey,
  type GroupPriority,
  type GroupQuotaRule,
  type QuotaProfile,
} from "./groupQuotaStore";

export const UNGROUPED_GROUP_ID = "__ungrouped__";

export type GroupRowBadgeTone = "ok" | "warn" | "over" | "paused";

export interface GroupRowBadge {
  readonly tone: GroupRowBadgeTone;
  readonly label: string;
  readonly title: string;
}

export interface GroupThreadViewItem {
  readonly key: string;
  readonly environmentId: EnvironmentId | null;
  readonly threadId: string;
  readonly projectId: string | null;
  readonly title: string;
  readonly status: "running" | "waiting" | "paused" | "settled" | "idle";
  readonly snoozedUntil: string | null;
  readonly totalAgentTimeMs: number;
  readonly todayAgentTimeMs: number;
  readonly windowAgentTimeMs: number;
  readonly completedRunsWindow: number;
  readonly tokens: GroupTokenTotals;
  readonly totalTokens: number;
  readonly apiCostUsd: number;
  readonly subscriptionEstimatedUsd: number;
  readonly totalEstimatedUsd: number;
  readonly models: ReadonlyArray<GroupModelMetric>;
  readonly shell: EnvironmentThreadShell | null;
}

export interface GroupDailyRun {
  readonly day: string;
  readonly count: number;
}

export interface GroupViewItem {
  readonly groupId: string | null;
  readonly key: string;
  readonly label: string;
  readonly rule: GroupQuotaRule | null;
  readonly priority: GroupPriority;
  readonly threadCount: number;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly pausedCount: number;
  readonly settledCount: number;
  readonly idleCount: number;
  readonly isPaused: boolean;
  readonly totalAgentTimeMs: number;
  readonly todayAgentTimeMs: number;
  readonly windowAgentTimeMs: number;
  readonly completedRunsByDay: ReadonlyArray<GroupDailyRun>;
  readonly completedRunsWindow: number;
  readonly tokens: GroupTokenTotals;
  readonly totalTokens: number;
  readonly apiCostUsd: number;
  readonly subscriptionEstimatedUsd: number;
  readonly totalEstimatedUsd: number;
  readonly subscriptionShares: ReadonlyArray<GroupSubscriptionShare>;
  readonly models: ReadonlyArray<GroupModelMetric>;
  readonly topPoolKey: string | null;
  readonly quotaUsedValue: number;
  readonly quotaEvaluation: GroupQuotaEvaluation | null;
  readonly badge: GroupRowBadge | null;
  readonly earliestPoolResetAt: string | null;
  readonly threads: ReadonlyArray<GroupThreadViewItem>;
}

export interface PoolViewItem {
  readonly key: string;
  readonly scopeTargetKey: string;
  readonly driver: string;
  readonly poolKey: string;
  readonly label: string;
  readonly usedPercent: number | null;
  readonly remainingPercent: number | null;
  readonly resetsAt: string | null;
  readonly windowDurationMins: number | null;
  readonly monthlyUsd: number | null;
  readonly hourlyBurn6h: QuotaPoolPace["hourlyBurn6h"];
  readonly budgetPerHour: number | null;
  readonly burnPerHour: number | null;
  readonly paceMultiplier: number | null;
  readonly hoursUntilEmpty: number | null;
  readonly hoursUntilReset: number | null;
  readonly stale: boolean;
  readonly willExhaustBeforeReset: boolean;
}

export interface AttributionRow {
  readonly key: string;
  readonly groupId: string | null;
  readonly groupLabel: string;
  readonly poolKey: string;
  readonly provider: string;
  readonly model: string;
  readonly runs: number;
  readonly totalTokens: number;
  readonly apiCostUsd: number;
  readonly agentTimeMs: number;
  readonly shareOfPoolPercent: number | null;
  readonly groupIsPaused: boolean;
}

export interface GroupsDashboardViewModel {
  readonly groups: ReadonlyArray<GroupViewItem>;
  readonly ungrouped: GroupViewItem | null;
  readonly pools: ReadonlyArray<PoolViewItem>;
  readonly tightestPool: PoolViewItem | null;
  readonly attribution: ReadonlyArray<AttributionRow>;
  readonly fleet: {
    readonly total: number;
    readonly running: number;
    readonly waiting: number;
    readonly paused: number;
    readonly settled: number;
    readonly idle: number;
  };
  readonly totals: ReturnType<typeof reconcileGroupTotals>;
  readonly overBudgetCount: number;
  readonly warnBudgetCount: number;
  readonly totalWindowRuns: number;
  readonly dailyRuns7d: ReadonlyArray<GroupDailyRun>;
  readonly partial: boolean;
  readonly partialReasons: ReadonlyArray<string>;
}

function emptyTokens(): GroupTokenTotals {
  return { input: 0, cached: 0, output: 0, reasoning: 0 };
}

function sumTokens(t: GroupTokenTotals): number {
  return t.input + t.cached + t.output + t.reasoning;
}

function addTokens(a: GroupTokenTotals, b: GroupTokenTotals): GroupTokenTotals {
  return {
    input: a.input + b.input,
    cached: a.cached + b.cached,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
  };
}

function resolveThreadStatus(
  shell: EnvironmentThreadShell | null,
  fallbackStatus: string,
  snoozedUntil: string | null,
  nowMs: number,
): GroupThreadViewItem["status"] {
  const effectiveSnooze = shell?.snoozedUntil ?? snoozedUntil;
  if (effectiveSnooze && Date.parse(effectiveSnooze) > nowMs) {
    return "paused";
  }
  if (shell) {
    if (shell.hasPendingApprovals || shell.hasPendingUserInput || shell.hasActionableProposedPlan) {
      return "waiting";
    }
    if (threadRuntimeIsActive(shell.runtime) || shell.remoteWorking) {
      return "running";
    }
    if (shell.settledAt !== null && shell.settledOverride !== "active") {
      return "settled";
    }
    return "idle";
  }
  const lower = fallbackStatus.toLowerCase();
  if (lower.includes("running") || lower.includes("active") || lower.includes("stream")) {
    return "running";
  }
  if (lower.includes("wait") || lower.includes("pending") || lower.includes("approval")) {
    return "waiting";
  }
  if (lower.includes("settled")) {
    return "settled";
  }
  return "idle";
}

function estimateSubscriptionShareUsd(
  share: GroupSubscriptionShare,
  usdToIdrRate: number,
  priceOverrides: Readonly<Record<string, number>>,
  poolMonthlyUsd: number | null,
): number {
  if (
    typeof share.estimatedUsd === "number" &&
    Number.isFinite(share.estimatedUsd) &&
    share.estimatedUsd >= 0
  ) {
    return share.estimatedUsd;
  }
  if (
    share.percentOfPool === null ||
    !Number.isFinite(share.percentOfPool) ||
    share.percentOfPool <= 0
  ) {
    return 0;
  }
  const resolved = resolveSubscriptionMonthlyPriceUsd({
    provider: share.driver as never,
    overrides: priceOverrides,
  });
  const monthlyUsd = resolved?.monthlyUsd ?? poolMonthlyUsd;
  if (!monthlyUsd || usdToIdrRate <= 0) return 0;
  const budget = computeSubscriptionWindowCost({
    monthlyUsd,
    windowKind: share.poolKey === "gemini" || share.poolKey === "3p" ? "weekly" : "weekly",
    percentUsed: 100,
    scale: "per_100_percent",
    usdToIdrRate,
  });
  if (!budget) return 0;
  return ((budget.costIdrAtScale / usdToIdrRate) * share.percentOfPool) / 100;
}

function quotaUsedForRule(
  kind: GroupQuotaKind,
  rule: GroupQuotaRule,
  group: {
    readonly subscriptionShares: ReadonlyArray<GroupSubscriptionShare>;
    readonly apiCostUsd: number;
    readonly totalEstimatedUsd: number;
    readonly totalTokens: number;
  },
  usdToIdrRate: number,
): number {
  switch (kind) {
    case "weekly_percent": {
      const targetPool = rule.poolKey?.trim().toLowerCase();
      let sum = 0;
      for (const share of group.subscriptionShares) {
        if (targetPool && share.poolKey.toLowerCase() !== targetPool) continue;
        if (typeof share.percentOfPool === "number" && Number.isFinite(share.percentOfPool)) {
          sum += share.percentOfPool;
        }
      }
      return sum;
    }
    case "period_usd":
      return group.totalEstimatedUsd;
    case "period_idr":
      return usdToIdrRate > 0 ? group.totalEstimatedUsd * usdToIdrRate : 0;
    case "period_tokens":
      return group.totalTokens;
  }
}

export function formatBadgeFromState(
  input: {
    readonly isPaused: boolean;
    readonly evaluation: GroupQuotaEvaluation | null;
  },
  resolve: M = mSource,
): GroupRowBadge | null {
  if (input.isPaused) {
    return {
      tone: "paused",
      label: resolve(msg("Paused")),
      title: resolve(msg("All threads in this group are paused or snoozed")),
    };
  }
  if (!input.evaluation || input.evaluation.limit <= 0) return null;
  const pct = Math.round(input.evaluation.percent);
  const status: GroupQuotaStatus = input.evaluation.status;
  return {
    tone: status,
    label: `${pct}%`,
    title:
      status === "over"
        ? resolve(msg`Over budget (${{ pct }}% of quota limit)`)
        : status === "warn"
          ? resolve(msg`Approaching quota (${{ pct }}% of quota limit)`)
          : resolve(msg`${{ pct }}% of quota limit used`),
  };
}

function mergeModels(lists: ReadonlyArray<ReadonlyArray<GroupModelMetric>>): GroupModelMetric[] {
  const byKey = new Map<string, GroupModelMetric>();
  for (const list of lists) {
    for (const m of list) {
      const k = `${m.provider}\0${m.instanceId ?? ""}\0${m.model}\0${m.poolKey}`;
      const prev = byKey.get(k);
      if (!prev) {
        byKey.set(k, { ...m });
      } else {
        byKey.set(k, {
          ...prev,
          inputTokens: prev.inputTokens + m.inputTokens,
          cachedTokens: prev.cachedTokens + m.cachedTokens,
          outputTokens: prev.outputTokens + m.outputTokens,
          reasoningTokens: prev.reasoningTokens + m.reasoningTokens,
          costUsd: prev.costUsd + m.costUsd,
          runs: prev.runs + m.runs,
          agentTimeMs: prev.agentTimeMs + m.agentTimeMs,
        });
      }
    }
  }
  return [...byKey.values()].sort(
    (a, b) =>
      b.costUsd - a.costUsd ||
      b.inputTokens +
        b.cachedTokens +
        b.outputTokens +
        b.reasoningTokens -
        (a.inputTokens + a.cachedTokens + a.outputTokens + a.reasoningTokens),
  );
}

function mergeDailyRuns(lists: ReadonlyArray<ReadonlyArray<GroupDailyRun>>): GroupDailyRun[] {
  const byDay = new Map<string, number>();
  for (const list of lists) {
    for (const item of list) {
      byDay.set(item.day, (byDay.get(item.day) ?? 0) + item.count);
    }
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, count]) => ({ day, count }));
}

function mergeShares(
  lists: ReadonlyArray<ReadonlyArray<GroupSubscriptionShare>>,
): GroupSubscriptionShare[] {
  const byKey = new Map<string, GroupSubscriptionShare>();
  for (const list of lists) {
    for (const share of list) {
      const k = `${share.scopeTargetKey}\0${share.driver}\0${share.poolKey}`;
      const prev = byKey.get(k);
      if (!prev) {
        byKey.set(k, { ...share });
      } else {
        const pct =
          prev.percentOfPool !== null || share.percentOfPool !== null
            ? (prev.percentOfPool ?? 0) + (share.percentOfPool ?? 0)
            : null;
        const usd =
          prev.estimatedUsd !== null || share.estimatedUsd !== null
            ? (prev.estimatedUsd ?? 0) + (share.estimatedUsd ?? 0)
            : null;
        byKey.set(k, {
          ...prev,
          percentOfPool: pct,
          estimatedUsd: usd,
        });
      }
    }
  }
  return [...byKey.values()];
}

export interface BuildGroupsViewModelInput {
  readonly reports: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly report: GroupMetricsReport;
  }>;
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly allowedProjectKeys: ReadonlySet<string> | null;
  readonly profile: QuotaProfile;
  readonly usdToIdrRate: number;
  readonly subscriptionPriceOverrides: Readonly<Record<string, number>>;
  readonly nowMs: number;
}

export function buildGroupsViewModel(input: BuildGroupsViewModelInput): GroupsDashboardViewModel {
  const shellByThreadId = new Map<string, EnvironmentThreadShell>();
  for (const shell of input.shells) {
    if (shell.archivedAt !== null) continue;
    const projectKey = `${shell.environmentId}:${shell.projectId}`;
    if (input.allowedProjectKeys !== null && !input.allowedProjectKeys.has(projectKey)) {
      continue;
    }
    shellByThreadId.set(shell.id, shell);
  }

  // Merge pools across environments, deduplicating by scopeTargetKey + poolKey.
  const poolMonthlyByKey = new Map<string, number | null>();
  const poolMap = new Map<string, PoolViewItem>();
  const partialReasons: string[] = [];
  let partial = false;

  for (const { report } of input.reports) {
    if (report.partial) partial = true;
    for (const reason of report.partialReasons) {
      if (!partialReasons.includes(reason)) partialReasons.push(reason);
    }
    for (const pool of report.pools) {
      const k = `${pool.scopeTargetKey}\0${pool.poolKey}`;
      poolMonthlyByKey.set(k, pool.monthlyUsd);
      const pace = computePoolPace({
        remainingPercent: pool.remainingPercent,
        resetsAt: pool.resetsAt,
        nowMs: input.nowMs,
        hourlyBurn6h: pool.hourlyBurn6h,
        reservePercent: input.profile.reservePercent,
      });
      const hoursUntilEmpty = pace.hoursUntilEmpty ?? pool.hoursUntilEmpty;
      const hoursUntilReset = pace.hoursUntilReset ?? pool.hoursUntilReset;
      const willExhaustBeforeReset =
        hoursUntilEmpty !== null &&
        hoursUntilReset !== null &&
        hoursUntilReset > 0 &&
        hoursUntilEmpty < hoursUntilReset;

      poolMap.set(k, {
        key: k,
        scopeTargetKey: pool.scopeTargetKey,
        driver: pool.driver,
        poolKey: pool.poolKey,
        label: pool.label,
        usedPercent: pool.usedPercent,
        remainingPercent: pool.remainingPercent,
        resetsAt: pool.resetsAt,
        windowDurationMins: pool.windowDurationMins,
        monthlyUsd: pool.monthlyUsd,
        hourlyBurn6h: pool.hourlyBurn6h,
        budgetPerHour: pace.budgetPerHour ?? pool.budgetPerHour,
        burnPerHour: pace.burnPerHour,
        paceMultiplier: pace.paceMultiplier ?? pool.paceMultiplier,
        hoursUntilEmpty,
        hoursUntilReset,
        stale: pool.stale === true,
        willExhaustBeforeReset,
      });
    }
  }

  const pools = [...poolMap.values()].sort((a, b) => {
    const ar = a.remainingPercent ?? Number.POSITIVE_INFINITY;
    const br = b.remainingPercent ?? Number.POSITIVE_INFINITY;
    if (ar !== br) return ar - br;
    return (b.paceMultiplier ?? 0) - (a.paceMultiplier ?? 0);
  });

  const tightestPool = pools.find((p) => p.remainingPercent !== null) ?? pools[0] ?? null;

  // Group accumulator across environments + shells.
  interface GroupAcc {
    groupId: string | null;
    label: string;
    totalAgentTimeMs: number;
    todayAgentTimeMs: number;
    windowAgentTimeMs: number;
    tokens: GroupTokenTotals;
    apiCostUsd: number;
    shares: GroupSubscriptionShare[][];
    models: GroupModelMetric[][];
    dailyRuns: GroupDailyRun[][];
    threads: Map<string, GroupThreadViewItem>;
  }

  const groupAccMap = new Map<string, GroupAcc>();
  const ensureAcc = (groupId: string | null, label: string): GroupAcc => {
    const k = groupId ?? UNGROUPED_GROUP_ID;
    let acc = groupAccMap.get(k);
    if (!acc) {
      acc = {
        groupId,
        label: label || (groupId ? groupId : mSource(msg("Ungrouped"))),
        totalAgentTimeMs: 0,
        todayAgentTimeMs: 0,
        windowAgentTimeMs: 0,
        tokens: emptyTokens(),
        apiCostUsd: 0,
        shares: [],
        models: [],
        dailyRuns: [],
        threads: new Map(),
      };
      groupAccMap.set(k, acc);
    }
    return acc;
  };

  const seenThreadIds = new Set<string>();

  for (const { environmentId, report } of input.reports) {
    for (const group of report.groups) {
      // Filter threads when an active SidebarProfile scopes projects.
      const filteredThreads: GroupThreadMetric[] =
        input.allowedProjectKeys === null
          ? [...group.threads]
          : group.threads.filter((t) => {
              const shell = shellByThreadId.get(t.threadId);
              if (shell) return true;
              if (!t.projectId) return false;
              return input.allowedProjectKeys!.has(`${environmentId}:${t.projectId}`);
            });

      if (input.allowedProjectKeys !== null && filteredThreads.length === 0) {
        continue;
      }

      const acc = ensureAcc(group.groupId, group.label);
      acc.shares.push([...group.subscriptionShares]);

      if (input.allowedProjectKeys === null) {
        acc.totalAgentTimeMs += group.totalAgentTimeMs;
        acc.todayAgentTimeMs += group.todayAgentTimeMs;
        acc.windowAgentTimeMs += group.windowAgentTimeMs;
        acc.tokens = addTokens(acc.tokens, group.tokens);
        acc.apiCostUsd += group.apiCostUsd;
        acc.models.push([...group.models]);
        acc.dailyRuns.push([...group.completedRunsByDay]);
      } else {
        for (const t of filteredThreads) {
          acc.totalAgentTimeMs += t.totalAgentTimeMs;
          acc.todayAgentTimeMs += t.todayAgentTimeMs;
          acc.windowAgentTimeMs += t.windowAgentTimeMs;
          acc.tokens = addTokens(acc.tokens, t.tokens);
          acc.apiCostUsd += t.apiCostUsd;
          acc.models.push([...t.models]);
          acc.dailyRuns.push([...t.completedRunsByDay]);
        }
      }

      for (const t of filteredThreads) {
        seenThreadIds.add(t.threadId);
        const shell = shellByThreadId.get(t.threadId) ?? null;
        const subUsd = t.subscriptionShares.reduce((sum, s) => {
          const pm = poolMonthlyByKey.get(`${s.scopeTargetKey}\0${s.poolKey}`) ?? null;
          return (
            sum +
            estimateSubscriptionShareUsd(
              s,
              input.usdToIdrRate,
              input.subscriptionPriceOverrides,
              pm,
            )
          );
        }, 0);
        const status = resolveThreadStatus(shell, t.status, t.snoozedUntil, input.nowMs);
        acc.threads.set(`${environmentId}:${t.threadId}`, {
          key: `${environmentId}:${t.threadId}`,
          environmentId: shell?.environmentId ?? environmentId,
          threadId: t.threadId,
          projectId: shell?.projectId ?? t.projectId,
          title: shell?.title ?? t.title,
          status,
          snoozedUntil: shell?.snoozedUntil ?? t.snoozedUntil,
          totalAgentTimeMs: t.totalAgentTimeMs,
          todayAgentTimeMs: t.todayAgentTimeMs,
          windowAgentTimeMs: t.windowAgentTimeMs,
          completedRunsWindow: t.completedRunsByDay.reduce((s, d) => s + d.count, 0),
          tokens: t.tokens,
          totalTokens: sumTokens(t.tokens),
          apiCostUsd: t.apiCostUsd,
          subscriptionEstimatedUsd: subUsd,
          totalEstimatedUsd: t.apiCostUsd + subUsd,
          models: t.models,
          shell,
        });
      }
    }
  }

  // Ensure live sidebar Thread Groups appear even before server report loads or has runs.
  for (const shell of shellByThreadId.values()) {
    if (seenThreadIds.has(shell.id)) continue;
    const groupId = shell.group?.id ?? null;
    const label = shell.group?.name ?? "Ungrouped";
    const acc = ensureAcc(groupId, label);
    const status = resolveThreadStatus(shell, "idle", shell.snoozedUntil, input.nowMs);
    acc.threads.set(`${shell.environmentId}:${shell.id}`, {
      key: `${shell.environmentId}:${shell.id}`,
      environmentId: shell.environmentId,
      threadId: shell.id,
      projectId: shell.projectId,
      title: shell.title,
      status,
      snoozedUntil: shell.snoozedUntil,
      totalAgentTimeMs: 0,
      todayAgentTimeMs: 0,
      windowAgentTimeMs: 0,
      completedRunsWindow: 0,
      tokens: emptyTokens(),
      totalTokens: 0,
      apiCostUsd: 0,
      subscriptionEstimatedUsd: 0,
      totalEstimatedUsd: 0,
      models: [],
      shell,
    });
  }

  const allGroupItems: GroupViewItem[] = [];
  const reconcilable: GroupUsageMetric[] = [];
  let fleetRunning = 0;
  let fleetWaiting = 0;
  let fleetPaused = 0;
  let fleetSettled = 0;
  let fleetIdle = 0;
  let overBudgetCount = 0;
  let warnBudgetCount = 0;

  for (const acc of groupAccMap.values()) {
    const threads = [...acc.threads.values()].sort(
      (a, b) =>
        b.totalEstimatedUsd - a.totalEstimatedUsd ||
        b.totalTokens - a.totalTokens ||
        b.totalAgentTimeMs - a.totalAgentTimeMs,
    );
    let runningCount = 0;
    let waitingCount = 0;
    let pausedCount = 0;
    let settledCount = 0;
    let idleCount = 0;
    for (const t of threads) {
      if (t.status === "running") runningCount += 1;
      else if (t.status === "waiting") waitingCount += 1;
      else if (t.status === "paused") pausedCount += 1;
      else if (t.status === "settled") settledCount += 1;
      else idleCount += 1;
    }
    fleetRunning += runningCount;
    fleetWaiting += waitingCount;
    fleetPaused += pausedCount;
    fleetSettled += settledCount;
    fleetIdle += idleCount;

    const mergedShares = mergeShares(acc.shares).map((share) => {
      const pm = poolMonthlyByKey.get(`${share.scopeTargetKey}\0${share.poolKey}`) ?? null;
      return {
        ...share,
        estimatedUsd: estimateSubscriptionShareUsd(
          share,
          input.usdToIdrRate,
          input.subscriptionPriceOverrides,
          pm,
        ),
      };
    });
    const subscriptionEstimatedUsd = mergedShares.reduce(
      (sum, s) => sum + (s.estimatedUsd ?? 0),
      0,
    );
    const totalEstimatedUsd = acc.apiCostUsd + subscriptionEstimatedUsd;
    const mergedModels = mergeModels(acc.models);
    const mergedRuns = mergeDailyRuns(acc.dailyRuns);
    const completedRunsWindow = mergedRuns.reduce((s, d) => s + d.count, 0);
    const totalTokens = sumTokens(acc.tokens);
    const rule = input.profile.rules[groupRuleKey(acc.groupId)] ?? null;
    const priority: GroupPriority = rule?.priority ?? "normal";
    const quotaUsedValue = rule
      ? quotaUsedForRule(
          rule.kind,
          rule,
          {
            subscriptionShares: mergedShares,
            apiCostUsd: acc.apiCostUsd,
            totalEstimatedUsd,
            totalTokens,
          },
          input.usdToIdrRate,
        )
      : 0;
    const quotaEvaluation = rule
      ? evaluateGroupQuota({
          kind: rule.kind,
          limit: rule.limit,
          warnPercent: rule.warnPercent,
          usedValue: quotaUsedValue,
        })
      : null;

    const isPaused = threads.length > 0 && pausedCount === threads.length;
    if (quotaEvaluation?.status === "over") overBudgetCount += 1;
    else if (quotaEvaluation?.status === "warn") warnBudgetCount += 1;

    const badge = formatBadgeFromState({ isPaused, evaluation: quotaEvaluation });
    const topPoolKey =
      mergedShares.sort((a, b) => (b.percentOfPool ?? 0) - (a.percentOfPool ?? 0))[0]?.poolKey ??
      (mergedModels[0]
        ? classifyQuotaPoolKey(mergedModels[0].provider, mergedModels[0].model)
        : null);

    let earliestPoolResetAt: string | null = null;
    for (const share of mergedShares) {
      const pool = poolMap.get(`${share.scopeTargetKey}\0${share.poolKey}`);
      if (pool?.resetsAt) {
        if (
          earliestPoolResetAt === null ||
          Date.parse(pool.resetsAt) < Date.parse(earliestPoolResetAt)
        ) {
          earliestPoolResetAt = pool.resetsAt;
        }
      }
    }
    if (earliestPoolResetAt === null && tightestPool?.resetsAt) {
      earliestPoolResetAt = tightestPool.resetsAt;
    }

    allGroupItems.push({
      groupId: acc.groupId,
      key: acc.groupId ?? UNGROUPED_GROUP_ID,
      label: acc.label,
      rule,
      priority,
      threadCount: threads.length,
      runningCount,
      waitingCount,
      pausedCount,
      settledCount,
      idleCount,
      isPaused,
      totalAgentTimeMs: acc.totalAgentTimeMs,
      todayAgentTimeMs: acc.todayAgentTimeMs,
      windowAgentTimeMs: acc.windowAgentTimeMs,
      completedRunsByDay: mergedRuns,
      completedRunsWindow,
      tokens: acc.tokens,
      totalTokens,
      apiCostUsd: acc.apiCostUsd,
      subscriptionEstimatedUsd,
      totalEstimatedUsd,
      subscriptionShares: mergedShares,
      models: mergedModels,
      topPoolKey,
      quotaUsedValue,
      quotaEvaluation,
      badge,
      earliestPoolResetAt,
      threads,
    });

    reconcilable.push({
      groupId: acc.groupId,
      label: acc.label,
      threadCount: threads.length,
      totalAgentTimeMs: acc.totalAgentTimeMs,
      todayAgentTimeMs: acc.todayAgentTimeMs,
      windowAgentTimeMs: acc.windowAgentTimeMs,
      completedRunsByDay: mergedRuns,
      tokens: acc.tokens,
      apiCostUsd: acc.apiCostUsd,
      subscriptionShares: mergedShares,
      models: mergedModels,
      hourlyBurn6h: [],
      threads: [],
    });
  }

  const priorityRank: Record<GroupPriority, number> = { high: 0, normal: 1, low: 2 };
  const statusRank = (g: GroupViewItem): number => {
    if (g.quotaEvaluation?.status === "over") return 0;
    if (g.quotaEvaluation?.status === "warn") return 1;
    if (g.runningCount > 0 || g.waitingCount > 0) return 2;
    if (g.isPaused) return 4;
    return 3;
  };

  const groups = allGroupItems
    .filter((g) => g.groupId !== null)
    .sort(
      (a, b) =>
        statusRank(a) - statusRank(b) ||
        priorityRank[a.priority] - priorityRank[b.priority] ||
        b.totalEstimatedUsd - a.totalEstimatedUsd ||
        a.label.localeCompare(b.label),
    );
  const ungrouped = allGroupItems.find((g) => g.groupId === null) ?? null;

  // Build ranked attribution rows across (group, pool, model).
  const attribution: AttributionRow[] = [];
  for (const g of allGroupItems) {
    const shareByPool = new Map<string, number>();
    for (const share of g.subscriptionShares) {
      if (share.percentOfPool !== null) {
        shareByPool.set(share.poolKey, (shareByPool.get(share.poolKey) ?? 0) + share.percentOfPool);
      }
    }
    for (const m of g.models) {
      attribution.push({
        key: `${g.key}\0${m.poolKey}\0${m.provider}\0${m.model}`,
        groupId: g.groupId,
        groupLabel: g.label,
        poolKey: m.poolKey,
        provider: m.provider,
        model: m.model,
        runs: m.runs,
        totalTokens: m.inputTokens + m.cachedTokens + m.outputTokens + m.reasoningTokens,
        apiCostUsd: m.costUsd,
        agentTimeMs: m.agentTimeMs,
        shareOfPoolPercent: shareByPool.get(m.poolKey) ?? null,
        groupIsPaused: g.isPaused,
      });
    }
  }
  attribution.sort(
    (a, b) =>
      b.apiCostUsd - a.apiCostUsd ||
      (b.shareOfPoolPercent ?? 0) - (a.shareOfPoolPercent ?? 0) ||
      b.totalTokens - a.totalTokens,
  );

  const dailyRuns7d = mergeDailyRuns(allGroupItems.map((g) => g.completedRunsByDay)).slice(-7);
  const totalWindowRuns = allGroupItems.reduce((s, g) => s + g.completedRunsWindow, 0);

  return {
    groups,
    ungrouped,
    pools,
    tightestPool,
    attribution,
    fleet: {
      total: fleetRunning + fleetWaiting + fleetPaused + fleetSettled + fleetIdle,
      running: fleetRunning,
      waiting: fleetWaiting,
      paused: fleetPaused,
      settled: fleetSettled,
      idle: fleetIdle,
    },
    totals: reconcileGroupTotals(reconcilable),
    overBudgetCount,
    warnBudgetCount,
    totalWindowRuns,
    dailyRuns7d,
    partial,
    partialReasons,
  };
}
