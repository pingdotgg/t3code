import {
  compareWrappedModelUsage,
  type EnvironmentId,
  type UsageAccessRequest,
  type UsageBucket,
  type UsageDay,
  type UsageProviderKind,
  type UsageSource,
  type WrappedDailyActivity,
  type WrappedDailyUsage,
  type WrappedModelUsage,
  type WrappedMonthlyModelUsage,
  type WrappedNotablePullRequest,
  type WrappedProjectStat,
  type WrappedProviderRelay,
  type WrappedProviderUsage,
  type WrappedSummary,
  type WrappedUsageStatus,
} from "@t3tools/contracts";
import { sourceIdentity } from "./usageMerge.ts";

// A per-device cutoff can discard the overall winner. Omit oversized breakdowns in full.
const MAX_MODEL_MONTHS = 512;

export function createWrappedMonthlyModels(limit = MAX_MODEL_MONTHS) {
  const rows = new Map<string, WrappedMonthlyModelUsage>();
  function add(
    monthIndex: number,
    { provider, model, records }: Pick<UsageBucket, "provider" | "model" | "records">,
    tokens: number,
  ) {
    if (rows.size > limit || (records === 0 && tokens === 0)) return;
    const key = `${monthIndex}\0${provider}\0${model}`;
    const prev = rows.get(key);
    rows.set(key, {
      monthIndex,
      provider,
      model,
      records: (prev?.records ?? 0) + records,
      tokens: (prev?.tokens ?? 0) + tokens,
    });
  }
  return {
    addBucket(bucket: UsageBucket, tokens: number) {
      add(Number(bucket.day.slice(5, 7)) - 1, bucket, tokens);
    },
    addModel(row: WrappedMonthlyModelUsage) {
      add(row.monthIndex, row, row.tokens);
    },
    values: () => (rows.size > limit ? undefined : Array.from(rows.values())),
  };
}

export interface EnvironmentWrapped {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly summary: WrappedSummary;
}

export type WrappedArchetypeId =
  | "swarm-commander"
  | "night-architect"
  | "full-access-daredevil"
  | "model-polyglot"
  | "deep-thinker"
  | "cache-whisperer"
  | "relentless-shipper"
  | "first-year-builder";

export interface WrappedArchetype {
  readonly id: WrappedArchetypeId;
  readonly title: string;
  readonly tagline: string;
  readonly evidence: string;
}

export interface WrappedBusiestDay {
  readonly day: string;
  readonly runs: number;
  readonly tokens: number;
}

export interface WrappedBusiestMonth {
  readonly month: string; // YYYY-MM
  readonly runs: number;
  readonly tokens: number;
}

export interface WrappedMergedSummary {
  readonly year: number;
  readonly timeZone: string;
  readonly environmentCount: number;
  readonly environmentLabels: readonly string[];
  readonly totalTokens: number;
  readonly totalInputTokens: number;
  readonly cacheHitRate: number;
  readonly reasoningShare: number;
  readonly totalToolCalls: number;
  readonly activeAgentHours: number;
  readonly longestTurnMinutes: number;
  readonly activeDays: number;
  readonly totalProjects: number;
  readonly longestStreakDays: number;
  readonly peakHour: number;
  readonly weekendShare: number;
  readonly lateNightShare: number;
  readonly fullAccessShare: number;
  readonly planModeShare: number;
  readonly busiestDay: WrappedBusiestDay | null;
  readonly busiestMonth: WrappedBusiestMonth | null;
  readonly archetype: WrappedArchetype;
  readonly orchestration: WrappedSummary["orchestration"];
  readonly usage: WrappedSummary["usage"];
  readonly timingsMs: WrappedSummary["timingsMs"];
}

function dayToUtcEpochDay(day: string): number | null {
  const parts = day.split("-");
  if (parts.length !== 3) return null;
  const y = Number.parseInt(parts[0] ?? "", 10);
  const m = Number.parseInt(parts[1] ?? "", 10);
  const d = Number.parseInt(parts[2] ?? "", 10);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

function computeLongestStreak(sortedDays: readonly string[]): number {
  let best = 0;
  let current = 0;
  let prevEpoch: number | null = null;
  for (const day of sortedDays) {
    const epoch = dayToUtcEpochDay(day);
    if (epoch === null) continue;
    if (prevEpoch !== null && epoch === prevEpoch + 1) {
      current += 1;
    } else if (prevEpoch === null || epoch !== prevEpoch) {
      current = 1;
    }
    if (current > best) best = current;
    prevEpoch = epoch;
  }
  return best;
}

function isWeekendDay(day: string): boolean {
  const epoch = dayToUtcEpochDay(day);
  if (epoch === null) return false;
  // 1970-01-01 (epoch day 0) was a Thursday (day 4).
  const weekday = (((epoch + 4) % 7) + 7) % 7;
  return weekday === 0 || weekday === 6;
}

function formatHourShort(hour: number): string {
  const normalized = ((hour % 24) + 24) % 24;
  if (normalized === 0) return "12 AM";
  if (normalized < 12) return `${normalized} AM`;
  if (normalized === 12) return "12 PM";
  return `${normalized - 12} PM`;
}

function deriveArchetype(input: {
  readonly userThreads: number;
  readonly subagentsSpawned: number;
  readonly workflowRuns: number;
  readonly totalToolCalls: number;
  readonly fullAccessShare: number;
  readonly planModeShare: number;
  readonly plans: number;
  readonly lateNightShare: number;
  readonly peakHour: number;
  readonly providers: readonly WrappedProviderUsage[];
  readonly totalTokens: number;
  readonly reasoningShare: number;
  readonly cacheHitRate: number;
  readonly cacheSavingsUsd: number;
  readonly longestStreakDays: number;
  readonly linkedPullRequests: number;
}): WrappedArchetype {
  if (input.userThreads < 5 && input.totalTokens < 2_000_000) {
    return {
      id: "first-year-builder",
      title: "First-Year Builder",
      tagline: "Just warming up your agent fleet for the year ahead.",
      evidence: `${input.userThreads} threads started in T3 Code`,
    };
  }

  const subagentRatio = input.userThreads > 0 ? input.subagentsSpawned / input.userThreads : 0;
  if (input.subagentsSpawned >= 50 && (subagentRatio >= 0.6 || input.workflowRuns >= 20)) {
    return {
      id: "swarm-commander",
      title: "Swarm Commander",
      tagline: "You don't prompt one agent. You orchestrate a fleet.",
      evidence: `${input.subagentsSpawned.toLocaleString()} subagents dispatched across ${input.userThreads.toLocaleString()} threads`,
    };
  }

  const significantProviders = input.providers.filter(
    (p) => input.totalTokens > 0 && p.tokens / input.totalTokens >= 0.08,
  );
  const topProviderShare =
    input.totalTokens > 0 && input.providers[0] ? input.providers[0].tokens / input.totalTokens : 1;
  if (significantProviders.length >= 3 && topProviderShare <= 0.68) {
    return {
      id: "model-polyglot",
      title: "Model Polyglot",
      tagline: "Right model for every job, with zero vendor lock-in.",
      evidence: `${significantProviders.length} active providers · top share ${Math.round(topProviderShare * 100)}%`,
    };
  }

  if (input.lateNightShare >= 0.28 || input.peakHour >= 22 || input.peakHour <= 3) {
    return {
      id: "night-architect",
      title: `${formatHourShort(input.peakHour)} Architect`,
      tagline: "Your best code ships while the rest of the world sleeps.",
      evidence: `Peak shipping hour at ${formatHourShort(input.peakHour)} · ${Math.round(input.lateNightShare * 100)}% late-night runs`,
    };
  }

  if (input.fullAccessShare >= 0.85 && input.totalToolCalls >= 2_500) {
    return {
      id: "full-access-daredevil",
      title: "Full-Access Daredevil",
      tagline: "Handed the keys to the terminal and never looked back.",
      evidence: `${Math.round(input.fullAccessShare * 100)}% full-access threads · ${input.totalToolCalls.toLocaleString()} tool calls`,
    };
  }

  if (input.reasoningShare >= 0.35) {
    return {
      id: "deep-thinker",
      title: "Deep Thinker",
      tagline: "Measure twice in reasoning tokens, cut once in code.",
      evidence: `${Math.round(input.reasoningShare * 100)}% of output tokens spent reasoning`,
    };
  }

  if (input.cacheHitRate >= 0.85 && input.cacheSavingsUsd >= 100) {
    return {
      id: "cache-whisperer",
      title: "Cache Whisperer",
      tagline: "Turning massive context windows into pennies.",
      evidence: `${Math.round(input.cacheHitRate * 100)}% cache hit rate · $${Math.round(input.cacheSavingsUsd).toLocaleString()} saved`,
    };
  }

  return {
    id: "relentless-shipper",
    title: "Relentless Shipper",
    tagline: "Day after day, commit after commit, always moving forward.",
    evidence: `${input.longestStreakDays}-day streak · ${input.linkedPullRequests.toLocaleString()} linked PRs`,
  };
}

export function mergeWrappedSummaries(
  entries: ReadonlyArray<EnvironmentWrapped>,
  fallbackYear = 2026,
  fallbackTimeZone = "UTC",
): WrappedMergedSummary {
  const year = entries[0]?.summary.year ?? fallbackYear;
  const timeZone = entries[0]?.summary.timeZone ?? fallbackTimeZone;
  const environmentLabels = entries.map((e) => e.label);

  let userThreads = 0;
  let subagentThreads = 0;
  let forkThreads = 0;
  let worktreeThreads = 0;
  let sharedThreads = 0;
  let totalRuns = 0;
  let completedRuns = 0;
  let interruptedRuns = 0;
  let userMessages = 0;
  let humanPrompts = 0;
  let agentPrompts = 0;
  let mobilePrompts = 0;
  let liveSteers = 0;
  let maxSubagentFanOut = 0;
  let failedCommands = 0;
  let rollbacks = 0;
  let usageLimitHits = 0;
  let wallClockActiveSeconds = 0;
  let busiestHourAgentSeconds = 0;
  let busiestHourAt: string | null = null;
  const relayMap = new Map<string, WrappedProviderRelay>();
  let activeAgentSeconds = 0;
  let longestTurnSeconds = 0;
  let peakConcurrentAgents = 0;
  let peakConcurrentThreads = 0;
  let peakConcurrentSubagents = 0;
  let peakConcurrentAt: string | null = null;
  let medianPromptMinute: number | null = null;
  let medianSourceRuns = -1;
  let medianSources = 0;
  let firstThreadAt: string | null = null;
  let lastActivityAt: string | null = null;
  let deepestThread: WrappedSummary["orchestration"]["deepestThread"] = null;

  const tools = {
    commandExecutions: 0,
    dynamicTools: 0,
    fileChanges: 0,
    webSearches: 0,
    fileSearches: 0,
    subagentsSpawned: 0,
    compactions: 0,
    providerHandoffs: 0,
    plans: 0,
    approvalsResolved: 0,
    questionsAnswered: 0,
    checkpoints: 0,
    secretRequests: 0,
  };
  const shipping = {
    linkedPullRequests: 0,
    mergedPullRequests: 0,
    netDeletingPullRequests: 0,
    linesAdded: 0,
    linesDeleted: 0,
    filesEdited: 0,
    threadsWithPullRequests: 0,
    workflowRuns: 0,
    scheduledTaskRuns: 0,
  };
  const modes = {
    fullAccessThreads: 0,
    approvalRequiredThreads: 0,
    autoThreads: 0,
    planModeThreads: 0,
  };

  const projectMap = new Map<
    string,
    { projectId: string; title: string; threads: number; runs: number }
  >();
  const dailyActivityMap = new Map<UsageDay, { runs: number; threads: number }>();
  const hourlyRuns = Array.from({ length: 24 }, () => 0);
  const monthlySubagentThreads = Array.from({ length: 12 }, () => 0);
  const monthlyMergedPullRequests = Array.from({ length: 12 }, () => 0);
  const notablePrMap = new Map<string, WrappedNotablePullRequest>();

  const usageTotals = {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
  let costUsd = 0;
  let cacheSavingsUsd = 0;
  let speedPremiumUsd = 0;
  let distinctSessions = 0;
  let records = 0;
  let unpricedRecords = 0;
  const providerMap = new Map<UsageProviderKind, WrappedProviderUsage>();
  const modelMap = new Map<string, WrappedModelUsage>();
  const monthlyModels = createWrappedMonthlyModels(Infinity);
  let hasCompleteHistory = true;
  const dailyUsageMap = new Map<UsageDay, { tokens: number; costUsd: number; records: number }>();
  const seenSourceKeys = new Set<string>();
  const getSourceId = sourceIdentity(
    entries.flatMap((entry) => entry.summary.usage.sources.map((s) => s.fingerprint)),
  );
  const mergedSources: UsageSource[] = [];
  const mergedAccessRequests: UsageAccessRequest[] = [];
  let pricingStatus: WrappedSummary["usage"]["pricingStatus"] = "unavailable";

  let maxSqliteMs = 0;
  let maxUsageMs = 0;
  let maxTotalMs = 0;
  let anyProvisional = false;
  let anyOkUsage = false;
  let anyNeedsAccess = false;
  let anySkipped = false;

  const usageStatusRank = (status: WrappedUsageStatus): number => {
    if (status === "ok") return 3;
    if (status === "provisional") return 2;
    if (status === "needs_access") return 1;
    return 0;
  };
  const usageEntries = [...entries].sort((a, b) => {
    const rankDiff =
      usageStatusRank(b.summary.usage.status) - usageStatusRank(a.summary.usage.status);
    if (rankDiff !== 0) return rankDiff;
    if (b.summary.usage.records !== a.summary.usage.records) {
      return b.summary.usage.records - a.summary.usage.records;
    }
    return (
      b.summary.usage.costUsd - a.summary.usage.costUsd ||
      Number(!!b.summary.usage.monthlyModels?.length) -
        Number(!!a.summary.usage.monthlyModels?.length)
    );
  });

  for (const { summary } of entries) {
    const o = summary.orchestration;
    userThreads += o.userThreads;
    subagentThreads += o.subagentThreads;
    forkThreads += o.forkThreads;
    worktreeThreads += o.worktreeThreads;
    sharedThreads += o.sharedThreads;
    totalRuns += o.totalRuns;
    completedRuns += o.completedRuns;
    interruptedRuns += o.interruptedRuns ?? 0;
    userMessages += o.userMessages;
    humanPrompts += o.humanPrompts ?? o.userMessages;
    agentPrompts += o.agentPrompts ?? 0;
    mobilePrompts += o.mobilePrompts ?? 0;
    liveSteers += o.liveSteers ?? 0;
    if ((o.maxSubagentFanOut ?? 0) > maxSubagentFanOut) {
      maxSubagentFanOut = o.maxSubagentFanOut ?? 0;
    }
    failedCommands += o.failedCommands ?? 0;
    rollbacks += o.rollbacks ?? 0;
    usageLimitHits += o.usageLimitHits ?? 0;
    wallClockActiveSeconds += o.wallClockActiveSeconds ?? 0;
    if ((o.busiestHourAgentSeconds ?? 0) > busiestHourAgentSeconds) {
      busiestHourAgentSeconds = o.busiestHourAgentSeconds ?? 0;
      busiestHourAt = o.busiestHourAt ?? null;
    }
    for (const relay of o.providerRelays ?? []) {
      const key = `${relay.from}->${relay.to}`;
      const existing = relayMap.get(key);
      relayMap.set(key, {
        from: relay.from,
        to: relay.to,
        count: (existing?.count ?? 0) + relay.count,
      });
    }
    activeAgentSeconds += o.activeAgentSeconds;
    if (o.longestTurnSeconds > longestTurnSeconds) longestTurnSeconds = o.longestTurnSeconds;
    const envPeak = o.peakConcurrentAgents ?? 0;
    if (envPeak > peakConcurrentAgents) {
      peakConcurrentAgents = envPeak;
      peakConcurrentThreads = o.peakConcurrentThreads ?? envPeak;
      peakConcurrentSubagents = o.peakConcurrentSubagents ?? 0;
      peakConcurrentAt = o.peakConcurrentAt ?? null;
    }
    if (o.medianPromptMinute != null) medianSources += 1;
    if (o.medianPromptMinute != null && o.totalRuns > medianSourceRuns) {
      medianPromptMinute = o.medianPromptMinute;
      medianSourceRuns = o.totalRuns;
    }
    if (o.firstThreadAt !== null && (firstThreadAt === null || o.firstThreadAt < firstThreadAt)) {
      firstThreadAt = o.firstThreadAt;
    }
    if (
      o.lastActivityAt !== null &&
      (lastActivityAt === null || o.lastActivityAt > lastActivityAt)
    ) {
      lastActivityAt = o.lastActivityAt;
    }
    if (
      o.deepestThread !== null &&
      (deepestThread === null || o.deepestThread.runs > deepestThread.runs)
    ) {
      deepestThread = o.deepestThread;
    }

    tools.commandExecutions += o.tools.commandExecutions;
    tools.dynamicTools += o.tools.dynamicTools;
    tools.fileChanges += o.tools.fileChanges;
    tools.webSearches += o.tools.webSearches;
    tools.fileSearches += o.tools.fileSearches;
    tools.subagentsSpawned += o.tools.subagentsSpawned;
    tools.compactions += o.tools.compactions;
    tools.providerHandoffs += o.tools.providerHandoffs;
    tools.plans += o.tools.plans;
    tools.approvalsResolved += o.tools.approvalsResolved;
    tools.questionsAnswered += o.tools.questionsAnswered;
    tools.checkpoints += o.tools.checkpoints;
    tools.secretRequests += o.tools.secretRequests;

    shipping.linkedPullRequests += o.shipping.linkedPullRequests;
    shipping.mergedPullRequests += o.shipping.mergedPullRequests ?? 0;
    shipping.netDeletingPullRequests += o.shipping.netDeletingPullRequests ?? 0;
    shipping.linesAdded += o.shipping.linesAdded ?? 0;
    shipping.linesDeleted += o.shipping.linesDeleted ?? 0;
    shipping.filesEdited += o.shipping.filesEdited ?? 0;
    shipping.threadsWithPullRequests += o.shipping.threadsWithPullRequests;
    shipping.workflowRuns += o.shipping.workflowRuns;
    shipping.scheduledTaskRuns += o.shipping.scheduledTaskRuns;
    for (let m = 0; m < 12; m++) {
      monthlyMergedPullRequests[m] =
        (monthlyMergedPullRequests[m] ?? 0) + (o.shipping.monthlyMergedPullRequests?.[m] ?? 0);
      monthlySubagentThreads[m] =
        (monthlySubagentThreads[m] ?? 0) + (o.monthlySubagentThreads?.[m] ?? 0);
    }
    for (const pr of o.shipping.notablePullRequests ?? []) {
      const key =
        pr.repository && pr.number !== null
          ? `${pr.repository}#${pr.number}`
          : pr.title.toLowerCase();
      const prev = notablePrMap.get(key);
      if (
        prev === undefined ||
        pr.linesAdded + pr.linesDeleted > prev.linesAdded + prev.linesDeleted
      ) {
        notablePrMap.set(key, pr);
      }
    }

    modes.fullAccessThreads += o.modes.fullAccessThreads;
    modes.approvalRequiredThreads += o.modes.approvalRequiredThreads;
    modes.autoThreads += o.modes.autoThreads;
    modes.planModeThreads += o.modes.planModeThreads;

    for (const p of o.topProjects) {
      const key = p.title.toLowerCase();
      const existing = projectMap.get(key) ?? {
        projectId: p.projectId,
        title: p.title,
        threads: 0,
        runs: 0,
      };
      existing.threads += p.threads;
      existing.runs += p.runs;
      projectMap.set(key, existing);
    }

    for (const d of o.dailyActivity) {
      const existing = dailyActivityMap.get(d.day) ?? { runs: 0, threads: 0 };
      existing.runs += d.runs;
      existing.threads += d.threads;
      dailyActivityMap.set(d.day, existing);
    }

    for (let h = 0; h < 24; h++) {
      hourlyRuns[h] = (hourlyRuns[h] ?? 0) + (o.hourlyRuns[h] ?? 0);
    }

    maxSqliteMs = Math.max(maxSqliteMs, summary.timingsMs.sqliteMs);
    maxUsageMs = Math.max(maxUsageMs, summary.timingsMs.usageMs);
    maxTotalMs = Math.max(maxTotalMs, summary.timingsMs.totalMs);
  }

  // One machine's median is exact. Machines only share an hourly histogram, so across several the
  // median is read from that, placed inside its hour by how far into the hour's runs it falls.
  if (medianSources > 1) {
    const hourlyTotal = hourlyRuns.reduce((sum, count) => sum + count, 0);
    const target = Math.floor(hourlyTotal / 2);
    let seen = 0;
    for (let hour = 0; hour < 24 && hourlyTotal > 0; hour += 1) {
      const count = hourlyRuns[hour] ?? 0;
      if (seen + count > target) {
        medianPromptMinute = hour * 60 + Math.min(59, Math.floor(((target - seen) / count) * 60));
        break;
      }
      seen += count;
    }
  }

  // Merge usage sorted by scan completeness so a complete scan claims shared sources before a partial one.
  for (const { summary } of usageEntries) {
    const u = summary.usage;
    if (u.status === "provisional") anyProvisional = true;
    else if (u.status === "ok") anyOkUsage = true;
    else if (u.status === "needs_access") anyNeedsAccess = true;
    else if (u.status === "skipped") anySkipped = true;

    for (const req of u.accessRequests) {
      mergedAccessRequests.push(req);
    }

    // Deduplicate shared-volume sources (e.g. Windows + WSL) at both environment and provider level.
    let hasDuplicateOnly = u.sources.length > 0;
    const providerSourceCounts = new Map<UsageProviderKind, { total: number; dup: number }>();
    for (const source of u.sources) {
      const key = getSourceId(source.fingerprint);
      const counts = providerSourceCounts.get(source.fingerprint.provider) ?? { total: 0, dup: 0 };
      counts.total += 1;
      if (seenSourceKeys.has(key)) {
        counts.dup += 1;
      } else {
        seenSourceKeys.add(key);
        mergedSources.push(source);
        hasDuplicateOnly = false;
      }
      providerSourceCounts.set(source.fingerprint.provider, counts);
    }
    if (hasDuplicateOnly) continue;

    const duplicateProviders = new Set<UsageProviderKind>();
    for (const [provider, counts] of providerSourceCounts) {
      if (counts.total > 0 && counts.dup === counts.total) {
        duplicateProviders.add(provider);
      }
    }

    if (u.pricingStatus === "fresh") pricingStatus = "fresh";
    else if (u.pricingStatus === "cached" && pricingStatus === "unavailable")
      pricingStatus = "cached";

    let totalEnvProviderTokens = 0;
    let keptEnvProviderTokens = 0;
    let dupCostUsd = 0;
    let dupCacheSavingsUsd = 0;
    let dupSessions = 0;
    let dupRecords = 0;
    let dupReasoningTokens = 0;

    for (const p of u.providers) {
      totalEnvProviderTokens += p.tokens;
      if (duplicateProviders.has(p.provider)) {
        dupCostUsd += p.costUsd;
        dupCacheSavingsUsd += p.cacheSavingsUsd;
        dupSessions += p.sessions;
        dupRecords += p.records;
        dupReasoningTokens += p.reasoningTokens;
        continue;
      }
      keptEnvProviderTokens += p.tokens;
      const existing = providerMap.get(p.provider);
      providerMap.set(
        p.provider,
        existing
          ? {
              provider: p.provider,
              tokens: existing.tokens + p.tokens,
              reasoningTokens: existing.reasoningTokens + p.reasoningTokens,
              costUsd: existing.costUsd + p.costUsd,
              cacheSavingsUsd: existing.cacheSavingsUsd + p.cacheSavingsUsd,
              sessions: existing.sessions + p.sessions,
              records: existing.records + p.records,
            }
          : p,
      );
    }

    const tokenScale =
      duplicateProviders.size > 0 && totalEnvProviderTokens > 0
        ? keptEnvProviderTokens / totalEnvProviderTokens
        : 1;
    const costScale =
      duplicateProviders.size > 0 && u.costUsd > 0
        ? Math.max(0, u.costUsd - dupCostUsd) / u.costUsd
        : tokenScale;
    const recordScale =
      duplicateProviders.size > 0 && u.records > 0
        ? Math.max(0, u.records - dupRecords) / u.records
        : tokenScale;

    usageTotals.uncachedInputTokens += Math.round(u.totals.uncachedInputTokens * tokenScale);
    usageTotals.cachedInputTokens += Math.round(u.totals.cachedInputTokens * tokenScale);
    usageTotals.cacheCreationTokens += Math.round(u.totals.cacheCreationTokens * tokenScale);
    usageTotals.outputTokens += Math.round(u.totals.outputTokens * tokenScale);
    usageTotals.reasoningTokens += Math.max(0, u.totals.reasoningTokens - dupReasoningTokens);
    costUsd += Math.max(0, u.costUsd - dupCostUsd);
    cacheSavingsUsd += Math.max(0, u.cacheSavingsUsd - dupCacheSavingsUsd);
    speedPremiumUsd += u.speedPremiumUsd * costScale;
    distinctSessions += Math.max(0, u.distinctSessions - dupSessions);
    records += Math.max(0, u.records - dupRecords);
    unpricedRecords += Math.round(u.unpricedRecords * recordScale);

    let missingRecords = u.records - dupRecords;
    let missingTokens =
      duplicateProviders.size > 0
        ? keptEnvProviderTokens
        : u.totals.uncachedInputTokens +
          u.totals.cachedInputTokens +
          u.totals.cacheCreationTokens +
          u.totals.outputTokens;
    for (const row of u.monthlyModels ?? []) {
      if (duplicateProviders.has(row.provider)) continue;
      monthlyModels.addModel(row);
      missingRecords -= row.records;
      missingTokens -= row.tokens;
    }
    if (missingRecords > 0 || missingTokens > 0) hasCompleteHistory = false;

    for (const m of u.models) {
      if (duplicateProviders.has(m.provider)) continue;
      if (!u.monthlyModels?.length && (m.records > 0 || m.tokens > 0)) hasCompleteHistory = false;
      const key = `${m.provider}\0${m.model}`;
      const existing = modelMap.get(key);
      modelMap.set(
        key,
        existing
          ? {
              provider: m.provider,
              model: m.model,
              tokens: existing.tokens + m.tokens,
              costUsd: existing.costUsd + m.costUsd,
              records: existing.records + m.records,
            }
          : m,
      );
    }

    for (const d of u.dailyUsage) {
      const existing = dailyUsageMap.get(d.day) ?? { tokens: 0, costUsd: 0, records: 0 };
      existing.tokens += Math.round(d.tokens * tokenScale);
      existing.costUsd += d.costUsd * costScale;
      existing.records += Math.round(d.records * recordScale);
      dailyUsageMap.set(d.day, existing);
    }
  }

  const topProjects: WrappedProjectStat[] = Array.from(projectMap.values())
    .sort((a, b) => b.runs - a.runs || b.threads - a.threads)
    .slice(0, 6);

  const dailyActivity: WrappedDailyActivity[] = Array.from(dailyActivityMap.entries())
    .map(([day, stats]) => ({ day, runs: stats.runs, threads: stats.threads }))
    .sort((a, b) => a.day.localeCompare(b.day));

  const providers: WrappedProviderUsage[] = Array.from(providerMap.values()).sort(
    (a, b) => b.tokens - a.tokens || b.costUsd - a.costUsd,
  );
  const models: WrappedModelUsage[] = Array.from(modelMap.values())
    .sort(compareWrappedModelUsage)
    .slice(0, 8);
  const dailyUsage: WrappedDailyUsage[] = Array.from(dailyUsageMap.entries())
    .map(([day, stats]) => ({
      day,
      tokens: stats.tokens,
      costUsd: stats.costUsd,
      records: stats.records,
    }))
    .sort((a, b) => a.day.localeCompare(b.day));

  let usageStatus: WrappedUsageStatus = "unavailable";
  if (anyProvisional) usageStatus = "provisional";
  else if (anyOkUsage) usageStatus = "ok";
  else if (anyNeedsAccess) usageStatus = "needs_access";
  else if (anySkipped) usageStatus = "skipped";

  const totalInputTokens =
    usageTotals.uncachedInputTokens +
    usageTotals.cachedInputTokens +
    usageTotals.cacheCreationTokens;
  const totalTokens = totalInputTokens + usageTotals.outputTokens;
  const cacheHitRate = totalInputTokens > 0 ? usageTotals.cachedInputTokens / totalInputTokens : 0;
  const reasoningShare =
    usageTotals.outputTokens > 0
      ? Math.min(1, usageTotals.reasoningTokens / usageTotals.outputTokens)
      : 0;
  const totalToolCalls =
    tools.commandExecutions +
    tools.dynamicTools +
    tools.fileChanges +
    tools.webSearches +
    tools.fileSearches;

  const combinedDaysSet = new Set<string>();
  const dayScoreMap = new Map<string, { runs: number; tokens: number }>();
  for (const d of dailyActivity) {
    if (d.runs > 0 || d.threads > 0) combinedDaysSet.add(d.day);
    const cur = dayScoreMap.get(d.day) ?? { runs: 0, tokens: 0 };
    cur.runs += d.runs;
    dayScoreMap.set(d.day, cur);
  }
  for (const d of dailyUsage) {
    if (d.tokens > 0 || d.records > 0) combinedDaysSet.add(d.day);
    const cur = dayScoreMap.get(d.day) ?? { runs: 0, tokens: 0 };
    cur.tokens += d.tokens;
    dayScoreMap.set(d.day, cur);
  }
  const sortedActiveDays = Array.from(combinedDaysSet).sort((a, b) => a.localeCompare(b));
  const longestStreakDays = computeLongestStreak(sortedActiveDays);

  let weekendDays = 0;
  for (const day of sortedActiveDays) {
    if (isWeekendDay(day)) weekendDays += 1;
  }
  const weekendShare = sortedActiveDays.length > 0 ? weekendDays / sortedActiveDays.length : 0;

  let busiestDay: WrappedBusiestDay | null = null;
  const monthMap = new Map<string, { runs: number; tokens: number }>();
  for (const [day, stats] of dayScoreMap.entries()) {
    if (
      busiestDay === null ||
      stats.tokens > busiestDay.tokens ||
      (stats.tokens === busiestDay.tokens && stats.runs > busiestDay.runs)
    ) {
      busiestDay = { day, runs: stats.runs, tokens: stats.tokens };
    }
    const month = day.slice(0, 7);
    const curMonth = monthMap.get(month) ?? { runs: 0, tokens: 0 };
    curMonth.runs += stats.runs;
    curMonth.tokens += stats.tokens;
    monthMap.set(month, curMonth);
  }

  let busiestMonth: WrappedBusiestMonth | null = null;
  for (const [month, stats] of monthMap.entries()) {
    if (
      busiestMonth === null ||
      stats.tokens > busiestMonth.tokens ||
      (stats.tokens === busiestMonth.tokens && stats.runs > busiestMonth.runs)
    ) {
      busiestMonth = { month, runs: stats.runs, tokens: stats.tokens };
    }
  }

  let peakHour = 14;
  let peakHourRuns = -1;
  let lateNightRuns = 0;
  let sumHourlyRuns = 0;
  for (let h = 0; h < 24; h++) {
    const count = hourlyRuns[h] ?? 0;
    sumHourlyRuns += count;
    if (h >= 22 || h <= 4) lateNightRuns += count;
    if (count > peakHourRuns) {
      peakHourRuns = count;
      peakHour = h;
    }
  }
  const lateNightShare = sumHourlyRuns > 0 ? lateNightRuns / sumHourlyRuns : 0;
  const modeDenominator =
    modes.fullAccessThreads + modes.approvalRequiredThreads + modes.autoThreads;
  const fullAccessShare = modeDenominator > 0 ? modes.fullAccessThreads / modeDenominator : 0;
  const planModeShare = userThreads > 0 ? modes.planModeThreads / userThreads : 0;

  const archetype = deriveArchetype({
    userThreads,
    subagentsSpawned: tools.subagentsSpawned,
    workflowRuns: shipping.workflowRuns,
    totalToolCalls,
    fullAccessShare,
    planModeShare,
    plans: tools.plans,
    lateNightShare,
    peakHour,
    providers,
    totalTokens,
    reasoningShare,
    cacheHitRate,
    cacheSavingsUsd,
    longestStreakDays,
    linkedPullRequests: shipping.linkedPullRequests,
  });

  return {
    year,
    timeZone,
    environmentCount: entries.length,
    environmentLabels,
    totalTokens,
    totalInputTokens,
    cacheHitRate,
    reasoningShare,
    totalToolCalls,
    activeAgentHours: Math.round((activeAgentSeconds / 3600) * 10) / 10,
    longestTurnMinutes: Math.round(longestTurnSeconds / 60),
    activeDays: sortedActiveDays.length,
    totalProjects: projectMap.size,
    longestStreakDays,
    peakHour,
    weekendShare,
    lateNightShare,
    fullAccessShare,
    planModeShare,
    busiestDay,
    busiestMonth,
    archetype,
    orchestration: {
      userThreads,
      subagentThreads,
      forkThreads,
      worktreeThreads,
      sharedThreads,
      totalRuns,
      completedRuns,
      interruptedRuns,
      userMessages,
      humanPrompts,
      agentPrompts,
      mobilePrompts,
      liveSteers,
      maxSubagentFanOut,
      failedCommands,
      rollbacks,
      usageLimitHits,
      wallClockActiveSeconds,
      busiestHourAgentSeconds,
      busiestHourAt,
      providerRelays: Array.from(relayMap.values())
        .sort((a, b) => b.count - a.count)
        .slice(0, 6),
      activeAgentSeconds,
      longestTurnSeconds,
      peakConcurrentAgents,
      peakConcurrentThreads,
      peakConcurrentSubagents,
      peakConcurrentAt,
      medianPromptMinute,
      firstThreadAt,
      lastActivityAt,
      deepestThread,
      tools,
      shipping: {
        ...shipping,
        notablePullRequests: Array.from(notablePrMap.values())
          .sort(
            (a, b) =>
              b.linesAdded + b.linesDeleted - (a.linesAdded + a.linesDeleted) ||
              (b.mergedAt ?? "").localeCompare(a.mergedAt ?? ""),
          )
          .slice(0, 6),
        monthlyMergedPullRequests,
      },
      modes,
      topProjects,
      dailyActivity,
      hourlyRuns,
      monthlySubagentThreads,
    },
    usage: {
      status: usageStatus,
      totals: usageTotals,
      costUsd,
      cacheSavingsUsd,
      speedPremiumUsd,
      distinctSessions,
      records,
      unpricedRecords,
      providers,
      models,
      monthlyModels: hasCompleteHistory ? monthlyModels.values() : undefined,
      dailyUsage,
      sources: mergedSources,
      accessRequests: mergedAccessRequests,
      pricingStatus,
    },
    timingsMs: {
      sqliteMs: maxSqliteMs,
      usageMs: maxUsageMs,
      totalMs: maxTotalMs,
    },
  };
}
