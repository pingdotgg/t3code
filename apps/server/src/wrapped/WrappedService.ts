import {
  WRAPPED_CONTRACT_VERSION,
  UsageDay,
  WrappedReadError,
  type UsageSummary,
  type WrappedDailyActivity,
  type WrappedDailyUsage,
  type WrappedModelUsage,
  type WrappedOrchestrationStats,
  type WrappedProjectStat,
  type WrappedProviderUsage,
  type WrappedSummary,
  type WrappedSummaryInput,
  type WrappedUsageStats,
  type WrappedUsageStatus,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as UsageService from "../usage/UsageService.ts";

const MAX_ACTIVE_TURN_SECONDS = 12 * 60 * 60;
const MAX_TOP_PROJECTS = 8;
const MAX_TOP_MODELS = 12;

interface LocalDateParts {
  readonly year: number;
  readonly day: UsageDay;
  readonly hour: number;
  readonly minute: number;
}

function createLocalDateFormatter(timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return (isoTimestamp: string): LocalDateParts | null => {
    const ms = Date.parse(isoTimestamp);
    if (!Number.isFinite(ms)) return null;
    const parts = formatter.formatToParts(ms);
    let year = "";
    let month = "";
    let day = "";
    let hour = "";
    let minute = "";
    for (const part of parts) {
      if (part.type === "year") year = part.value;
      else if (part.type === "month") month = part.value;
      else if (part.type === "day") day = part.value;
      else if (part.type === "hour") hour = part.value;
      else if (part.type === "minute") minute = part.value;
    }
    const yearNum = Number.parseInt(year, 10);
    const hourNum = Number.parseInt(hour, 10);
    const minuteNum = Number.parseInt(minute, 10);
    if (!Number.isFinite(yearNum) || !Number.isFinite(hourNum) || !Number.isFinite(minuteNum)) {
      return null;
    }
    return {
      year: yearNum,
      day: UsageDay.make(`${year}-${month}-${day}`),
      hour: hourNum === 24 ? 0 : hourNum,
      minute: minuteNum,
    };
  };
}

function extractPullRequestKeys(payload: Record<string, unknown>): ReadonlyArray<string> {
  const keys: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value !== "object" || value === null) return;
    const rec = value as Record<string, unknown>;
    const url = typeof rec.url === "string" ? rec.url.trim() : "";
    const repo = typeof rec.repository === "string" ? rec.repository.trim() : "";
    const num = typeof rec.number === "number" ? rec.number : null;
    if (repo.length > 0 && num !== null && Number.isInteger(num)) {
      const host =
        typeof rec.host === "string" && rec.host.trim().length > 0 ? rec.host.trim() : "github.com";
      keys.push(`${host}/${repo}#${num}`);
    } else if (url.length > 0) {
      keys.push(url);
    }
  };
  if (Array.isArray(payload.pullRequests)) {
    for (const item of payload.pullRequests) collect(item);
  }
  collect(payload.linkedPullRequest);
  collect(payload.branchPullRequest);
  return keys;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function emptyUsageStats(status: WrappedUsageStatus): WrappedUsageStats {
  return {
    status,
    totals: {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    costUsd: 0,
    cacheSavingsUsd: 0,
    speedPremiumUsd: 0,
    distinctSessions: 0,
    records: 0,
    unpricedRecords: 0,
    providers: [],
    models: [],
    dailyUsage: [],
    sources: [],
    accessRequests: [],
    pricingStatus: "unavailable",
  };
}

function aggregateUsageSummaryForWrapped(summary: UsageSummary): WrappedUsageStats {
  const totals = {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
  let costUsd = 0;
  let cacheSavingsUsd = 0;
  let speedPremiumUsd = 0;
  let records = 0;
  let unpricedRecords = 0;

  const providerMap = new Map<
    WrappedProviderUsage["provider"],
    {
      tokens: number;
      reasoningTokens: number;
      costUsd: number;
      cacheSavingsUsd: number;
      sessions: number;
      records: number;
    }
  >();
  const modelMap = new Map<
    string,
    {
      provider: WrappedModelUsage["provider"];
      model: string;
      tokens: number;
      costUsd: number;
      records: number;
    }
  >();
  const dailyMap = new Map<
    UsageDay,
    {
      tokens: number;
      costUsd: number;
      records: number;
    }
  >();

  for (const bucket of summary.buckets) {
    const bucketTokens =
      bucket.totals.uncachedInputTokens +
      bucket.totals.cachedInputTokens +
      bucket.totals.cacheCreationTokens +
      bucket.totals.outputTokens;
    totals.uncachedInputTokens += bucket.totals.uncachedInputTokens;
    totals.cachedInputTokens += bucket.totals.cachedInputTokens;
    totals.cacheCreationTokens += bucket.totals.cacheCreationTokens;
    totals.outputTokens += bucket.totals.outputTokens;
    totals.reasoningTokens += bucket.totals.reasoningTokens;
    costUsd += bucket.costUsd;
    cacheSavingsUsd += bucket.cacheSavingsUsd;
    speedPremiumUsd += bucket.speedPremiumUsd ?? 0;
    records += bucket.records;
    unpricedRecords += bucket.unpricedRecords;

    const providerEntry = providerMap.get(bucket.provider) ?? {
      tokens: 0,
      reasoningTokens: 0,
      costUsd: 0,
      cacheSavingsUsd: 0,
      sessions: 0,
      records: 0,
    };
    providerEntry.tokens += bucketTokens;
    providerEntry.reasoningTokens += bucket.totals.reasoningTokens;
    providerEntry.costUsd += bucket.costUsd;
    providerEntry.cacheSavingsUsd += bucket.cacheSavingsUsd;
    providerEntry.records += bucket.records;
    providerMap.set(bucket.provider, providerEntry);

    const modelKey = `${bucket.provider}\0${bucket.model}`;
    const modelEntry = modelMap.get(modelKey) ?? {
      provider: bucket.provider,
      model: bucket.model,
      tokens: 0,
      costUsd: 0,
      records: 0,
    };
    modelEntry.tokens += bucketTokens;
    modelEntry.costUsd += bucket.costUsd;
    modelEntry.records += bucket.records;
    modelMap.set(modelKey, modelEntry);

    const dailyEntry = dailyMap.get(bucket.day) ?? { tokens: 0, costUsd: 0, records: 0 };
    dailyEntry.tokens += bucketTokens;
    dailyEntry.costUsd += bucket.costUsd;
    dailyEntry.records += bucket.records;
    dailyMap.set(bucket.day, dailyEntry);
  }

  let distinctSessions = 0;
  let anyRefreshing = false;
  for (const source of summary.sources) {
    distinctSessions += source.distinctSessions;
    if (source.refreshing === true) anyRefreshing = true;
    const providerEntry = providerMap.get(source.fingerprint.provider);
    if (providerEntry) {
      providerEntry.sessions += source.distinctSessions;
    }
  }

  const providers: WrappedProviderUsage[] = Array.from(providerMap.entries())
    .map(([provider, stats]) => ({
      provider,
      tokens: stats.tokens,
      reasoningTokens: stats.reasoningTokens,
      costUsd: stats.costUsd,
      cacheSavingsUsd: stats.cacheSavingsUsd,
      sessions: stats.sessions,
      records: stats.records,
    }))
    .toSorted((a, b) => b.tokens - a.tokens || b.costUsd - a.costUsd);

  const models: WrappedModelUsage[] = Array.from(modelMap.values())
    .toSorted((a, b) => b.tokens - a.tokens || b.costUsd - a.costUsd)
    .slice(0, MAX_TOP_MODELS);

  const dailyUsage: WrappedDailyUsage[] = Array.from(dailyMap.entries())
    .map(([day, stats]) => ({
      day,
      tokens: stats.tokens,
      costUsd: stats.costUsd,
      records: stats.records,
    }))
    .toSorted((a, b) => a.day.localeCompare(b.day));

  const accessRequests = summary.accessRequests ?? [];
  let status: WrappedUsageStatus = "ok";
  if (anyRefreshing) {
    status = "provisional";
  } else if (summary.buckets.length === 0 && accessRequests.length > 0) {
    status = "needs_access";
  }

  return {
    status,
    totals,
    costUsd,
    cacheSavingsUsd,
    speedPremiumUsd,
    distinctSessions,
    records,
    unpricedRecords,
    providers,
    models,
    dailyUsage,
    sources: summary.sources,
    accessRequests,
    pricingStatus: summary.pricing.status,
  };
}

interface ThreadRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly runtimeMode: string;
  readonly interactionMode: string;
  readonly createdAt: string;
  readonly payloadJson: string;
}

interface RunRow {
  readonly threadId: string;
  readonly status: string;
  readonly requestedAt: string;
  readonly completedAt: string | null;
}

interface TurnDurationRow {
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

interface CountRow {
  readonly count: number;
}

interface KeyedCountRow {
  readonly key: string;
  readonly count: number;
}

interface RequestCountRow {
  readonly kind: string;
  readonly status: string;
  readonly count: number;
}

interface ProjectRow {
  readonly projectId: string;
  readonly title: string;
}

export class WrappedService extends Context.Service<
  WrappedService,
  {
    readonly readSummary: (
      input: WrappedSummaryInput,
    ) => Effect.Effect<WrappedSummary, WrappedReadError>;
  }
>()("t3/wrapped/WrappedService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const usageService = yield* UsageService.UsageService;

  const readSqliteStats = Effect.fn("WrappedService.readSqliteStats")(function* (
    year: number,
    formatLocal: (iso: string) => LocalDateParts | null,
  ) {
    const startMs = yield* Clock.currentTimeMillis;
    // Widen UTC bounds by 1 day on each side so every IANA timezone boundary is included before exact local-year filtering.
    const utcStart = `${year - 1}-12-31T00:00:00.000Z`;
    const utcEnd = `${year + 1}-01-02T00:00:00.000Z`;

    const [
      threadRows,
      runRows,
      turnRows,
      userMessageRows,
      turnItemCountRows,
      transferCountRows,
      planCountRows,
      requestCountRows,
      projectRows,
      workflowCountRows,
      scheduledTaskCountRows,
    ] = yield* Effect.all([
      sql<ThreadRow>`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          created_at AS "createdAt",
          payload_json AS "payloadJson"
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND created_at >= ${utcStart}
          AND created_at < ${utcEnd}
      `,
      sql<RunRow>`
        SELECT
          thread_id AS "threadId",
          status,
          requested_at AS "requestedAt",
          completed_at AS "completedAt"
        FROM orchestration_v2_projection_runs
        WHERE requested_at >= ${utcStart}
          AND requested_at < ${utcEnd}
      `,
      sql<TurnDurationRow>`
        SELECT
          started_at AS "startedAt",
          completed_at AS "completedAt"
        FROM orchestration_v2_projection_provider_turns
        WHERE started_at IS NOT NULL
          AND completed_at IS NOT NULL
          AND started_at >= ${utcStart}
          AND started_at < ${utcEnd}
      `,
      // Uses covering index `orchestration_v2_projection_messages_latest_user_idx` (role='user', thread_id, updated_at).
      sql<CountRow>`
        SELECT COUNT(*) AS "count"
        FROM orchestration_v2_projection_threads t
        INNER JOIN orchestration_v2_projection_messages m
          ON m.thread_id = t.thread_id
        WHERE t.deleted_at IS NULL
          AND m.role = 'user'
          AND m.updated_at >= ${utcStart}
          AND m.updated_at < ${utcEnd}
      `,
      // Uses covering index `orchestration_v2_projection_turn_items_thread_type_idx` without reading large item payloads.
      sql<KeyedCountRow>`
        SELECT ti.type AS "key", COUNT(*) AS "count"
        FROM orchestration_v2_projection_threads t
        INNER JOIN orchestration_v2_projection_turn_items ti
          ON ti.thread_id = t.thread_id
        WHERE t.deleted_at IS NULL
          AND t.created_at >= ${utcStart}
          AND t.created_at < ${utcEnd}
        GROUP BY ti.type
      `,
      sql<KeyedCountRow>`
        SELECT type AS "key", COUNT(*) AS "count"
        FROM orchestration_v2_projection_context_transfers
        WHERE updated_at >= ${utcStart}
          AND updated_at < ${utcEnd}
        GROUP BY type
      `,
      sql<CountRow>`
        SELECT COUNT(*) AS "count"
        FROM orchestration_v2_projection_plans p
        INNER JOIN orchestration_v2_projection_threads t
          ON t.thread_id = p.thread_id
        WHERE t.deleted_at IS NULL
          AND t.created_at >= ${utcStart}
          AND t.created_at < ${utcEnd}
      `,
      sql<RequestCountRow>`
        SELECT kind, status, COUNT(*) AS "count"
        FROM orchestration_v2_projection_runtime_requests
        WHERE created_at >= ${utcStart}
          AND created_at < ${utcEnd}
        GROUP BY kind, status
      `,
      sql<ProjectRow>`
        SELECT project_id AS "projectId", title
        FROM projection_projects
      `,
      sql<CountRow>`
        SELECT COUNT(*) AS "count"
        FROM workflow_runs
        WHERE started_at >= ${utcStart}
          AND started_at < ${utcEnd}
      `,
      sql<CountRow>`
        SELECT COALESCE(SUM(run_count), 0) AS "count"
        FROM scheduled_tasks
        WHERE last_run_at IS NOT NULL
          AND last_run_at >= ${utcStart}
          AND last_run_at < ${utcEnd}
      `,
    ]).pipe(Effect.mapError((cause) => new WrappedReadError({ stage: "sqlite", cause })));

    const projectTitles = new Map<string, string>();
    for (const row of projectRows) {
      projectTitles.set(row.projectId, row.title);
    }

    let userThreads = 0;
    let subagentThreads = 0;
    let forkThreads = 0;
    let worktreeThreads = 0;
    let sharedThreads = 0;
    let threadsWithPullRequests = 0;
    let fullAccessThreads = 0;
    let approvalRequiredThreads = 0;
    let autoThreads = 0;
    let planModeThreads = 0;
    let firstThreadAt: string | null = null;

    const distinctPrs = new Set<string>();
    const threadMeta = new Map<string, { projectId: string; title: string; isSubagent: boolean }>();
    const projectStats = new Map<string, { threads: number; runs: number }>();
    const dailyMap = new Map<UsageDay, { runs: number; threads: number }>();

    for (const row of threadRows) {
      const local = formatLocal(row.createdAt);
      if (local === null || local.year !== year) continue;

      const payload = parseJsonObject(row.payloadJson);
      const lineage =
        payload && typeof payload.lineage === "object" && payload.lineage !== null
          ? (payload.lineage as Record<string, unknown>)
          : null;
      const relationship = lineage?.relationshipToParent;
      const isSubagent =
        relationship === "subagent" || (payload !== null && payload.delegatedFrom != null);
      const isFork = relationship === "fork";

      threadMeta.set(row.threadId, {
        projectId: row.projectId,
        title: row.title,
        isSubagent,
      });

      if (isSubagent) {
        subagentThreads += 1;
      } else {
        userThreads += 1;
        if (firstThreadAt === null || row.createdAt < firstThreadAt) {
          firstThreadAt = row.createdAt;
        }
        const proj = projectStats.get(row.projectId) ?? { threads: 0, runs: 0 };
        proj.threads += 1;
        projectStats.set(row.projectId, proj);

        const dayEntry = dailyMap.get(local.day) ?? { runs: 0, threads: 0 };
        dayEntry.threads += 1;
        dailyMap.set(local.day, dayEntry);

        if (row.runtimeMode === "full-access") fullAccessThreads += 1;
        else if (row.runtimeMode === "approval-required") approvalRequiredThreads += 1;
        else if (row.runtimeMode === "auto") autoThreads += 1;

        if (row.interactionMode === "plan") planModeThreads += 1;
      }

      if (isFork) forkThreads += 1;
      if (payload && typeof payload.worktreePath === "string" && payload.worktreePath.length > 0) {
        worktreeThreads += 1;
      }
      if (payload && payload.guestShare != null) {
        sharedThreads += 1;
      }
      if (payload) {
        const prKeys = extractPullRequestKeys(payload);
        if (prKeys.length > 0) {
          threadsWithPullRequests += 1;
          for (const key of prKeys) distinctPrs.add(key);
        }
      }
    }

    let totalRuns = 0;
    let completedRuns = 0;
    let interruptedRuns = 0;
    let lastActivityAt: string | null = null;
    const hourlyRuns = Array.from({ length: 24 }, () => 0);
    const runsPerThread = new Map<string, number>();
    const promptMinutes: number[] = [];
    const sweepEvents: Array<{
      readonly ts: number;
      readonly delta: 1 | -1;
      readonly isSubagent: boolean;
      readonly iso: string;
    }> = [];

    for (const row of runRows) {
      const local = formatLocal(row.requestedAt);
      if (local === null || local.year !== year) continue;

      totalRuns += 1;
      if (row.completedAt !== null || row.status === "completed") {
        completedRuns += 1;
      }
      if (row.status === "interrupted" || row.status === "cancelled") {
        interruptedRuns += 1;
      }
      const activityTs = row.completedAt ?? row.requestedAt;
      if (lastActivityAt === null || activityTs > lastActivityAt) {
        lastActivityAt = activityTs;
      }

      hourlyRuns[local.hour] = (hourlyRuns[local.hour] ?? 0) + 1;
      promptMinutes.push(local.hour * 60 + local.minute);
      const dayEntry = dailyMap.get(local.day) ?? { runs: 0, threads: 0 };
      dayEntry.runs += 1;
      dailyMap.set(local.day, dayEntry);

      runsPerThread.set(row.threadId, (runsPerThread.get(row.threadId) ?? 0) + 1);

      const meta = threadMeta.get(row.threadId);
      const isSubagent = meta?.isSubagent ?? false;
      if (meta && !isSubagent) {
        const proj = projectStats.get(meta.projectId) ?? { threads: 0, runs: 0 };
        proj.runs += 1;
        projectStats.set(meta.projectId, proj);
      }

      if (row.completedAt !== null) {
        const startTs = Date.parse(row.requestedAt);
        const endTs = Date.parse(row.completedAt);
        if (Number.isFinite(startTs) && Number.isFinite(endTs) && endTs > startTs) {
          const cappedEnd = Math.min(endTs, startTs + MAX_ACTIVE_TURN_SECONDS * 1000);
          sweepEvents.push(
            { ts: startTs, delta: 1, isSubagent, iso: row.requestedAt },
            { ts: cappedEnd, delta: -1, isSubagent, iso: row.completedAt },
          );
        }
      }
    }

    // Sweep-line peak concurrency: process endings (-1) before starts (+1) at equal timestamps.
    sweepEvents.sort((a, b) => a.ts - b.ts || a.delta - b.delta);
    let activeThreads = 0;
    let activeSubagents = 0;
    let peakConcurrentAgents = 0;
    let peakConcurrentThreads = 0;
    let peakConcurrentSubagents = 0;
    let peakConcurrentAt: string | null = null;
    for (const ev of sweepEvents) {
      if (ev.isSubagent) activeSubagents += ev.delta;
      else activeThreads += ev.delta;
      const total = activeThreads + activeSubagents;
      if (total > peakConcurrentAgents) {
        peakConcurrentAgents = total;
        peakConcurrentThreads = activeThreads;
        peakConcurrentSubagents = activeSubagents;
        peakConcurrentAt = ev.iso;
      }
    }

    let medianPromptMinute: number | null = null;
    if (promptMinutes.length > 0) {
      promptMinutes.sort((a, b) => a - b);
      medianPromptMinute = promptMinutes[Math.floor(promptMinutes.length / 2)] ?? null;
    }

    let deepestThread: WrappedOrchestrationStats["deepestThread"] = null;
    for (const [threadId, runs] of runsPerThread.entries()) {
      const meta = threadMeta.get(threadId);
      if (!meta || meta.isSubagent) continue;
      if (deepestThread === null || runs > deepestThread.runs) {
        deepestThread = { title: meta.title, runs };
      }
    }

    let activeAgentSeconds = 0;
    let longestTurnSeconds = 0;
    for (const row of turnRows) {
      if (row.startedAt === null || row.completedAt === null) continue;
      const local = formatLocal(row.startedAt);
      if (local === null || local.year !== year) continue;
      const startTs = Date.parse(row.startedAt);
      const endTs = Date.parse(row.completedAt);
      if (!Number.isFinite(startTs) || !Number.isFinite(endTs) || endTs <= startTs) continue;
      const durationSec = Math.floor((endTs - startTs) / 1000);
      const capped = Math.min(durationSec, MAX_ACTIVE_TURN_SECONDS);
      activeAgentSeconds += capped;
      if (durationSec <= MAX_ACTIVE_TURN_SECONDS && durationSec > longestTurnSeconds) {
        longestTurnSeconds = durationSec;
      }
    }

    const turnItemCounts = new Map<string, number>();
    for (const row of turnItemCountRows) {
      turnItemCounts.set(row.key, Number(row.count));
    }
    const transferCounts = new Map<string, number>();
    for (const row of transferCountRows) {
      transferCounts.set(row.key, Number(row.count));
    }

    let approvalsResolved = 0;
    let questionsAnswered = 0;
    for (const row of requestCountRows) {
      if (row.status !== "resolved") continue;
      if (row.kind === "user_input") questionsAnswered += Number(row.count);
      else approvalsResolved += Number(row.count);
    }

    const topProjects: WrappedProjectStat[] = Array.from(projectStats.entries())
      .filter(([, stats]) => stats.threads > 0 || stats.runs > 0)
      .map(([projectId, stats]) => ({
        projectId,
        title: projectTitles.get(projectId) ?? projectId,
        threads: stats.threads,
        runs: stats.runs,
      }))
      .toSorted((a, b) => b.runs - a.runs || b.threads - a.threads)
      .slice(0, MAX_TOP_PROJECTS);

    const dailyActivity: WrappedDailyActivity[] = Array.from(dailyMap.entries())
      .map(([day, stats]) => ({
        day,
        runs: stats.runs,
        threads: stats.threads,
      }))
      .toSorted((a, b) => a.day.localeCompare(b.day));

    const stats: WrappedOrchestrationStats = {
      userThreads,
      subagentThreads,
      forkThreads,
      worktreeThreads,
      sharedThreads,
      totalRuns,
      completedRuns,
      interruptedRuns,
      userMessages: Number(userMessageRows[0]?.count ?? 0),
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
      tools: {
        commandExecutions: turnItemCounts.get("command_execution") ?? 0,
        dynamicTools: turnItemCounts.get("dynamic_tool") ?? 0,
        fileChanges: turnItemCounts.get("file_change") ?? 0,
        webSearches: turnItemCounts.get("web_search") ?? 0,
        fileSearches: turnItemCounts.get("file_search") ?? 0,
        subagentsSpawned: turnItemCounts.get("subagent") ?? 0,
        compactions: turnItemCounts.get("compaction") ?? 0,
        providerHandoffs:
          transferCounts.get("provider_handoff") ?? turnItemCounts.get("handoff") ?? 0,
        plans: Number(planCountRows[0]?.count ?? 0),
        approvalsResolved,
        questionsAnswered,
        checkpoints: turnItemCounts.get("checkpoint") ?? 0,
        secretRequests: turnItemCounts.get("secret_request") ?? 0,
      },
      shipping: {
        linkedPullRequests: distinctPrs.size,
        threadsWithPullRequests,
        workflowRuns: Number(workflowCountRows[0]?.count ?? 0),
        scheduledTaskRuns: Number(scheduledTaskCountRows[0]?.count ?? 0),
      },
      modes: {
        fullAccessThreads,
        approvalRequiredThreads,
        autoThreads,
        planModeThreads,
      },
      topProjects,
      dailyActivity,
      hourlyRuns,
    };

    return {
      stats,
      sqliteMs: Math.max(0, (yield* Clock.currentTimeMillis) - startMs),
    };
  });

  const readUsageStats = Effect.fn("WrappedService.readUsageStats")(function* (
    input: WrappedSummaryInput,
  ) {
    if (input.includeUsage === false) {
      return {
        stats: emptyUsageStats("skipped"),
        usageMs: 0,
      };
    }
    const startMs = yield* Clock.currentTimeMillis;
    const summary = yield* usageService
      .readSummary({
        sinceDay: UsageDay.make(`${input.year}-01-01`),
        untilDay: UsageDay.make(`${input.year}-12-31`),
        timeZone: input.timeZone,
        resolution: "day",
        ...(input.provisional !== undefined ? { provisional: input.provisional } : {}),
        ...(input.awaitRefresh !== undefined ? { awaitRefresh: input.awaitRefresh } : {}),
        ...(input.maxStaleMs !== undefined ? { maxStaleMs: input.maxStaleMs } : {}),
      })
      .pipe(
        Effect.catchTags({
          UsageReadError: () => Effect.succeed(null),
        }),
      );

    return {
      stats:
        summary === null
          ? emptyUsageStats("unavailable")
          : aggregateUsageSummaryForWrapped(summary),
      usageMs: Math.max(0, (yield* Clock.currentTimeMillis) - startMs),
    };
  });

  const readSummary = Effect.fn("WrappedService.readSummary")(function* (
    input: WrappedSummaryInput,
  ) {
    const totalStartMs = yield* Clock.currentTimeMillis;
    const formatLocal = yield* Effect.try({
      try: () => createLocalDateFormatter(input.timeZone),
      catch: (cause) => new WrappedReadError({ stage: "validation", cause }),
    });

    const [sqliteResult, usageResult] = yield* Effect.all(
      [readSqliteStats(input.year, formatLocal), readUsageStats(input)],
      { concurrency: 2 },
    );

    const totalMs = Math.max(0, (yield* Clock.currentTimeMillis) - totalStartMs);
    const generatedAt = DateTime.formatIso(yield* DateTime.now);
    return {
      contractVersion: WRAPPED_CONTRACT_VERSION,
      year: input.year,
      timeZone: input.timeZone,
      generatedAt,
      orchestration: sqliteResult.stats,
      usage: usageResult.stats,
      timingsMs: {
        sqliteMs: sqliteResult.sqliteMs,
        usageMs: usageResult.usageMs,
        totalMs,
      },
    } satisfies WrappedSummary;
  });

  return WrappedService.of({ readSummary });
});

export const layer = Layer.effect(WrappedService, make);
