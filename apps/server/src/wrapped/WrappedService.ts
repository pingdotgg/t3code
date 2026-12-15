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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as UsageService from "../usage/UsageService.ts";

const MAX_ACTIVE_TURN_SECONDS = 12 * 60 * 60;
const MAX_TOP_PROJECTS = 8;
const MAX_TOP_MODELS = 12;
const DEFAULT_USAGE_CACHE_MS = 60_000;
const MS_PER_DAY = 86_400_000;
const MS_PER_MINUTE = 60_000;

interface OffsetSegment {
  readonly startUtcMs: number;
  readonly endUtcMs: number;
  readonly offsetMs: number;
}

interface FastYearCalendar {
  readonly year: number;
  readonly timeZone: string;
  readonly yearStartUtcMs: number;
  readonly yearEndUtcMs: number;
  readonly utcStartIso: string;
  readonly utcEndIso: string;
  readonly localYearStartMs: number;
  readonly dayStrings: readonly UsageDay[];
  readonly segments: readonly OffsetSegment[];
  readonly toLocalPacked: (utcMs: number) => number;
}

const yearCalendarCache = new Map<string, FastYearCalendar>();

function resolveUtcOffsetMs(formatter: Intl.DateTimeFormat, utcMs: number): number {
  const flooredSecMs = Math.floor(utcMs / 1000) * 1000;
  const parts = formatter.formatToParts(flooredSecMs);
  let y = 0;
  let m = 1;
  let d = 1;
  let h = 0;
  let min = 0;
  let sec = 0;
  for (const part of parts) {
    if (part.type === "year") y = Number.parseInt(part.value, 10);
    else if (part.type === "month") m = Number.parseInt(part.value, 10);
    else if (part.type === "day") d = Number.parseInt(part.value, 10);
    else if (part.type === "hour") {
      const parsed = Number.parseInt(part.value, 10);
      h = parsed === 24 ? 0 : parsed;
    } else if (part.type === "minute") min = Number.parseInt(part.value, 10);
    else if (part.type === "second") sec = Number.parseInt(part.value, 10);
  }
  const asUtcMs = Date.UTC(y, m - 1, d, h, min, sec);
  return asUtcMs - flooredSecMs;
}

function localMidnightToUtcMs(formatter: Intl.DateTimeFormat, year: number): number {
  const targetLocalMs = Date.UTC(year, 0, 1, 0, 0, 0);
  let guess = targetLocalMs - resolveUtcOffsetMs(formatter, targetLocalMs);
  for (let i = 0; i < 3; i++) {
    const offset = resolveUtcOffsetMs(formatter, guess);
    const next = targetLocalMs - offset;
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

function getFastYearCalendar(year: number, timeZone: string): FastYearCalendar {
  const cacheKey = `${year}\0${timeZone}`;
  const cached = yearCalendarCache.get(cacheKey);
  if (cached) return cached;

  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const yearStartUtcMs = localMidnightToUtcMs(formatter, year);
  const yearEndUtcMs = localMidnightToUtcMs(formatter, year + 1);
  const localYearStartMs = Date.UTC(year, 0, 1, 0, 0, 0);
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const dayCount = isLeap ? 366 : 365;

  const monthLengths = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const dayStrings: UsageDay[] = new Array(dayCount);
  let dayIdx = 0;
  for (let m = 0; m < 12; m++) {
    const mm = String(m + 1).padStart(2, "0");
    const len = monthLengths[m]!;
    for (let d = 1; d <= len; d++) {
      dayStrings[dayIdx++] = UsageDay.make(`${year}-${mm}-${String(d).padStart(2, "0")}`);
    }
  }

  // Scan the year in 6h steps to capture exact DST transitions (0–2 per year).
  const stepMs = 6 * 3_600_000;
  const segments: OffsetSegment[] = [];
  let segStart = yearStartUtcMs;
  let segOffset = resolveUtcOffsetMs(formatter, yearStartUtcMs);

  for (let t = yearStartUtcMs + stepMs; t <= yearEndUtcMs; t += stepMs) {
    const probe = Math.min(t, yearEndUtcMs);
    const off = resolveUtcOffsetMs(formatter, probe);
    if (off !== segOffset) {
      let lo = Math.max(segStart, probe - stepMs);
      let hi = probe;
      while (hi - lo > 1000) {
        const mid = Math.floor((lo + hi) / 2);
        if (resolveUtcOffsetMs(formatter, mid) === segOffset) lo = mid;
        else hi = mid;
      }
      segments.push({ startUtcMs: segStart, endUtcMs: hi, offsetMs: segOffset });
      segStart = hi;
      segOffset = off;
    }
  }
  segments.push({ startUtcMs: segStart, endUtcMs: yearEndUtcMs, offsetMs: segOffset });

  // Fast-path closure for single-offset timezones (UTC, Asia/Kolkata, Asia/Tokyo, etc.).
  const seg0 = segments[0]!;
  const singleOffset = segments.length === 1;
  const toLocalPacked = singleOffset
    ? (utcMs: number): number => {
        if (utcMs < yearStartUtcMs || utcMs >= yearEndUtcMs) return -1;
        const delta = utcMs + seg0.offsetMs - localYearStartMs;
        const dayIndex = Math.floor(delta / MS_PER_DAY);
        if (dayIndex < 0 || dayIndex >= dayCount) return -1;
        const minuteOfDay = Math.floor((delta - dayIndex * MS_PER_DAY) / MS_PER_MINUTE);
        return (dayIndex << 11) | minuteOfDay;
      }
    : (utcMs: number): number => {
        if (utcMs < yearStartUtcMs || utcMs >= yearEndUtcMs) return -1;
        let offsetMs = seg0.offsetMs;
        for (let i = 0; i < segments.length; i++) {
          const seg = segments[i]!;
          if (utcMs < seg.endUtcMs) {
            offsetMs = seg.offsetMs;
            break;
          }
        }
        const delta = utcMs + offsetMs - localYearStartMs;
        const dayIndex = Math.floor(delta / MS_PER_DAY);
        if (dayIndex < 0 || dayIndex >= dayCount) return -1;
        const minuteOfDay = Math.floor((delta - dayIndex * MS_PER_DAY) / MS_PER_MINUTE);
        return (dayIndex << 11) | minuteOfDay;
      };

  const calendar: FastYearCalendar = {
    year,
    timeZone,
    yearStartUtcMs,
    yearEndUtcMs,
    utcStartIso: DateTime.formatIso(DateTime.makeUnsafe(yearStartUtcMs)),
    utcEndIso: DateTime.formatIso(DateTime.makeUnsafe(yearEndUtcMs)),
    localYearStartMs,
    dayStrings,
    segments,
    toLocalPacked,
  };
  if (yearCalendarCache.size > 64) {
    yearCalendarCache.clear();
  }
  yearCalendarCache.set(cacheKey, calendar);
  return calendar;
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

interface ThreadProjectedRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly runtimeMode: string;
  readonly interactionMode: string;
  readonly createdAt: string;
  readonly relationship: string | null;
  readonly hasDelegatedFrom: number;
  readonly hasWorktree: number;
  readonly hasGuestShare: number;
  readonly prJson: string | null;
}

interface RunRow {
  readonly threadId: string;
  readonly statusCode: number;
  readonly startMs: number;
  readonly endMs: number | null;
}

interface TurnAggregateRow {
  readonly activeAgentSeconds: number;
  readonly longestTurnSeconds: number;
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

interface WatermarkRow {
  readonly eventSeq: number;
  readonly threadRowId: number;
  readonly runRowId: number;
  readonly workflowRowId: number;
  readonly scheduledCount: number;
}

interface CachedSqliteEntry {
  readonly watermark: string;
  readonly stats: WrappedOrchestrationStats;
}

interface CachedUsageEntry {
  readonly stats: WrappedUsageStats;
  readonly fetchedAtMs: number;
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

  const sqliteCache = new Map<string, CachedSqliteEntry>();
  const sqliteInFlight = new Map<string, Deferred.Deferred<CachedSqliteEntry, WrappedReadError>>();
  const usageCache = new Map<string, CachedUsageEntry>();
  const usageInFlight = new Map<string, Deferred.Deferred<CachedUsageEntry, never>>();

  const readSqliteWatermark = Effect.fn("WrappedService.readSqliteWatermark")(function* () {
    const rows = yield* sql<WatermarkRow>`
      SELECT
        (SELECT COALESCE(MAX(sequence), 0) FROM orchestration_v2_events) AS "eventSeq",
        (SELECT COALESCE(MAX(rowid), 0) FROM orchestration_v2_projection_threads) AS "threadRowId",
        (SELECT COALESCE(MAX(rowid), 0) FROM orchestration_v2_projection_runs) AS "runRowId",
        (SELECT COALESCE(MAX(rowid), 0) FROM workflow_runs) AS "workflowRowId",
        (SELECT COALESCE(SUM(run_count), 0) FROM scheduled_tasks) AS "scheduledCount"
    `.pipe(Effect.mapError((cause) => new WrappedReadError({ stage: "sqlite", cause })));
    const r = rows[0];
    if (!r) return "0:0:0:0:0";
    return `${r.eventSeq}:${r.threadRowId}:${r.runRowId}:${r.workflowRowId}:${r.scheduledCount}`;
  });

  const computeSqliteStats = Effect.fn("WrappedService.computeSqliteStats")(function* (
    calendar: FastYearCalendar,
  ) {
    const utcStart = calendar.utcStartIso;
    const utcEnd = calendar.utcEndIso;
    const dayCount = calendar.dayStrings.length;
    const toLocalPacked = calendar.toLocalPacked;

    const [
      threadRows,
      runRows,
      turnAggRows,
      userMessageRows,
      turnItemCountRows,
      transferCountRows,
      planCountRows,
      requestCountRows,
      projectRows,
      workflowCountRows,
      scheduledTaskCountRows,
    ] = yield* Effect.all([
      // Guard json_extract with fast C-level instr() checks to skip JSON parsing on rows without each field.
      sql<ThreadProjectedRow>`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          created_at AS "createdAt",
          CASE
            WHEN instr(payload_json, '"relationshipToParent"') > 0
            THEN json_extract(payload_json, '$.lineage.relationshipToParent')
            ELSE NULL
          END AS "relationship",
          CASE
            WHEN instr(payload_json, '"delegatedFrom"') > 0
              AND json_extract(payload_json, '$.delegatedFrom') IS NOT NULL
            THEN 1 ELSE 0
          END AS "hasDelegatedFrom",
          CASE
            WHEN instr(payload_json, '"worktreePath"') > 0
              AND json_type(payload_json, '$.worktreePath') = 'text'
              AND length(json_extract(payload_json, '$.worktreePath')) > 0
            THEN 1 ELSE 0
          END AS "hasWorktree",
          CASE
            WHEN instr(payload_json, '"guestShare"') > 0
              AND json_extract(payload_json, '$.guestShare') IS NOT NULL
            THEN 1 ELSE 0
          END AS "hasGuestShare",
          CASE
            WHEN instr(payload_json, 'PullRequest') > 0 OR instr(payload_json, 'pullRequests') > 0
            THEN json_object(
              'pullRequests', json_extract(payload_json, '$.pullRequests'),
              'linkedPullRequest', json_extract(payload_json, '$.linkedPullRequest'),
              'branchPullRequest', json_extract(payload_json, '$.branchPullRequest')
            )
            ELSE NULL
          END AS "prJson"
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND created_at >= ${utcStart}
          AND created_at < ${utcEnd}
      `,
      // Covered by orchestration_v2_projection_runs_wrapped_idx(requested_at, completed_at, thread_id, status).
      // Return numeric epoch ms and integer status codes to avoid allocating 300k+ strings across SQLite->V8.
      sql<RunRow>`
        SELECT
          thread_id AS "threadId",
          CASE
            WHEN status = 'completed' THEN 1
            WHEN status = 'interrupted' OR status = 'cancelled' THEN 2
            ELSE 0
          END AS "statusCode",
          CAST(unixepoch(requested_at, 'subsec') * 1000 AS INTEGER) AS "startMs",
          CASE
            WHEN completed_at IS NOT NULL THEN CAST(unixepoch(completed_at, 'subsec') * 1000 AS INTEGER)
            ELSE NULL
          END AS "endMs"
        FROM orchestration_v2_projection_runs
        WHERE requested_at >= ${utcStart}
          AND requested_at < ${utcEnd}
      `,
      // Aggregated directly inside SQLite using partial covering index orchestration_v2_projection_provider_turns_wrapped_idx.
      sql<TurnAggregateRow>`
        SELECT
          COALESCE(
            SUM(
              MIN(
                CAST(unixepoch(completed_at, 'subsec') - unixepoch(started_at, 'subsec') AS INTEGER),
                ${MAX_ACTIVE_TURN_SECONDS}
              )
            ),
            0
          ) AS "activeAgentSeconds",
          COALESCE(
            MAX(
              CASE
                WHEN CAST(unixepoch(completed_at, 'subsec') - unixepoch(started_at, 'subsec') AS INTEGER) <= ${MAX_ACTIVE_TURN_SECONDS}
                THEN CAST(unixepoch(completed_at, 'subsec') - unixepoch(started_at, 'subsec') AS INTEGER)
                ELSE 0
              END
            ),
            0
          ) AS "longestTurnSeconds"
        FROM orchestration_v2_projection_provider_turns
        WHERE started_at IS NOT NULL
          AND completed_at IS NOT NULL
          AND started_at >= ${utcStart}
          AND started_at < ${utcEnd}
          AND completed_at > started_at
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
    for (let i = 0; i < projectRows.length; i++) {
      const row = projectRows[i]!;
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
    const dailyThreads = new Int32Array(dayCount);
    const dailyRuns = new Int32Array(dayCount);

    for (let i = 0; i < threadRows.length; i++) {
      const row = threadRows[i]!;
      const createdMs = Date.parse(row.createdAt);
      const packed = toLocalPacked(createdMs);
      if (packed < 0) continue;

      const isSubagent = row.relationship === "subagent" || row.hasDelegatedFrom === 1;
      const isFork = row.relationship === "fork";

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
        let proj = projectStats.get(row.projectId);
        if (proj === undefined) {
          proj = { threads: 0, runs: 0 };
          projectStats.set(row.projectId, proj);
        }
        proj.threads += 1;
        dailyThreads[packed >> 11] = (dailyThreads[packed >> 11] ?? 0) + 1;

        if (row.runtimeMode === "full-access") fullAccessThreads += 1;
        else if (row.runtimeMode === "approval-required") approvalRequiredThreads += 1;
        else if (row.runtimeMode === "auto") autoThreads += 1;

        if (row.interactionMode === "plan") planModeThreads += 1;
      }

      if (isFork) forkThreads += 1;
      if (row.hasWorktree === 1) worktreeThreads += 1;
      if (row.hasGuestShare === 1) sharedThreads += 1;
      if (row.prJson !== null) {
        const prPayload = parseJsonObject(row.prJson);
        if (prPayload !== null) {
          const prKeys = extractPullRequestKeys(prPayload);
          if (prKeys.length > 0) {
            threadsWithPullRequests += 1;
            for (let k = 0; k < prKeys.length; k++) {
              distinctPrs.add(prKeys[k]!);
            }
          }
        }
      }
    }

    let totalRuns = 0;
    let completedRuns = 0;
    let interruptedRuns = 0;
    let lastActivityTs = -1;
    const hourlyRunsTyped = new Int32Array(24);
    const minuteHistogram = new Uint32Array(1440);
    const runsPerThread = new Map<string, number>();
    // Packed sweep-line keys: ts * 4 + code (0=threadEnd, 1=subagentEnd, 2=threadStart, 3=subagentStart).
    // Ascending numeric sort processes endings (0,1) before starts (2,3) at equal timestamps with zero heap objects.
    const sweepKeys = new Float64Array(runRows.length * 2);
    let sweepLen = 0;
    const maxTurnMs = MAX_ACTIVE_TURN_SECONDS * 1000;

    for (let i = 0; i < runRows.length; i++) {
      const row = runRows[i]!;
      const startTs = row.startMs;
      const packed = toLocalPacked(startTs);
      if (packed < 0) continue;

      totalRuns += 1;
      const endTs = row.endMs;
      if (endTs !== null || row.statusCode === 1) {
        completedRuns += 1;
      }
      if (row.statusCode === 2) {
        interruptedRuns += 1;
      }
      const activityTs = endTs !== null ? endTs : startTs;
      if (activityTs > lastActivityTs) {
        lastActivityTs = activityTs;
      }

      const dayIdx = packed >> 11;
      const minuteOfDay = packed & 0x7ff;
      const hour = (minuteOfDay / 60) | 0;
      hourlyRunsTyped[hour] = (hourlyRunsTyped[hour] ?? 0) + 1;
      minuteHistogram[minuteOfDay] = (minuteHistogram[minuteOfDay] ?? 0) + 1;
      dailyRuns[dayIdx] = (dailyRuns[dayIdx] ?? 0) + 1;

      runsPerThread.set(row.threadId, (runsPerThread.get(row.threadId) ?? 0) + 1);

      const meta = threadMeta.get(row.threadId);
      const isSubagent = meta?.isSubagent ?? false;
      if (meta && !isSubagent) {
        let proj = projectStats.get(meta.projectId);
        if (proj === undefined) {
          proj = { threads: 0, runs: 0 };
          projectStats.set(meta.projectId, proj);
        }
        proj.runs += 1;
      }

      if (endTs !== null && endTs > startTs) {
        const cappedEnd = Math.min(endTs, startTs + maxTurnMs);
        const subBit = isSubagent ? 1 : 0;
        sweepKeys[sweepLen++] = startTs * 4 + (2 | subBit);
        sweepKeys[sweepLen++] = cappedEnd * 4 + subBit;
      }
    }
    const lastActivityAt =
      lastActivityTs >= 0 ? DateTime.formatIso(DateTime.makeUnsafe(lastActivityTs)) : null;

    const activeSweep = sweepKeys.subarray(0, sweepLen);
    activeSweep.sort();

    let activeThreads = 0;
    let activeSubagents = 0;
    let peakConcurrentAgents = 0;
    let peakConcurrentThreads = 0;
    let peakConcurrentSubagents = 0;
    let peakConcurrentTs = -1;
    for (let i = 0; i < sweepLen; i++) {
      const key = activeSweep[i]!;
      const code = key % 4;
      const delta = code >= 2 ? 1 : -1;
      if ((code & 1) === 1) activeSubagents += delta;
      else activeThreads += delta;
      const total = activeThreads + activeSubagents;
      if (total > peakConcurrentAgents) {
        peakConcurrentAgents = total;
        peakConcurrentThreads = activeThreads;
        peakConcurrentSubagents = activeSubagents;
        peakConcurrentTs = (key - code) / 4;
      }
    }
    const peakConcurrentAt =
      peakConcurrentTs >= 0 ? DateTime.formatIso(DateTime.makeUnsafe(peakConcurrentTs)) : null;

    // Exact median from O(1440) minute histogram — avoids O(N log N) sort over 100k+ timestamps.
    let medianPromptMinute: number | null = null;
    if (totalRuns > 0) {
      const targetIndex = Math.floor(totalRuns / 2);
      let seen = 0;
      for (let m = 0; m < 1440; m++) {
        seen += minuteHistogram[m]!;
        if (seen > targetIndex) {
          medianPromptMinute = m;
          break;
        }
      }
    }

    let deepestThread: WrappedOrchestrationStats["deepestThread"] = null;
    for (const [threadId, runs] of runsPerThread.entries()) {
      const meta = threadMeta.get(threadId);
      if (!meta || meta.isSubagent) continue;
      if (deepestThread === null || runs > deepestThread.runs) {
        deepestThread = { title: meta.title, runs };
      }
    }

    const turnAgg = turnAggRows[0];
    const activeAgentSeconds = Number(turnAgg?.activeAgentSeconds ?? 0);
    const longestTurnSeconds = Number(turnAgg?.longestTurnSeconds ?? 0);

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

    const dailyActivity: WrappedDailyActivity[] = [];
    for (let d = 0; d < dayCount; d++) {
      const runs = dailyRuns[d]!;
      const threads = dailyThreads[d]!;
      if (runs > 0 || threads > 0) {
        dailyActivity.push({
          day: calendar.dayStrings[d]!,
          runs,
          threads,
        });
      }
    }

    const hourlyRuns = Array.from(hourlyRunsTyped);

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

    return stats;
  });

  const readSqliteStatsCached = Effect.fn("WrappedService.readSqliteStatsCached")(function* (
    calendar: FastYearCalendar,
  ) {
    const startMs = yield* Clock.currentTimeMillis;
    const key = `${calendar.year}\0${calendar.timeZone}`;
    const watermark = yield* readSqliteWatermark();
    const cached = sqliteCache.get(key);
    if (cached !== undefined && cached.watermark === watermark) {
      return {
        stats: cached.stats,
        sqliteMs: Math.max(0, (yield* Clock.currentTimeMillis) - startMs),
      };
    }

    const existing = sqliteInFlight.get(key);
    if (existing !== undefined) {
      const entry = yield* Deferred.await(existing);
      return {
        stats: entry.stats,
        sqliteMs: Math.max(0, (yield* Clock.currentTimeMillis) - startMs),
      };
    }

    const deferred = yield* Deferred.make<CachedSqliteEntry, WrappedReadError>();
    sqliteInFlight.set(key, deferred);
    const entry = yield* computeSqliteStats(calendar).pipe(
      Effect.map((stats): CachedSqliteEntry => ({ watermark, stats })),
      Effect.tap((computed) =>
        Effect.sync(() => {
          if (sqliteCache.size > 32) sqliteCache.clear();
          sqliteCache.set(key, computed);
        }),
      ),
      Effect.tap((computed) => Deferred.succeed(deferred, computed)),
      Effect.tapError((error) => Deferred.fail(deferred, error)),
      Effect.ensuring(
        Effect.sync(() => {
          sqliteInFlight.delete(key);
        }),
      ),
    );

    return {
      stats: entry.stats,
      sqliteMs: Math.max(0, (yield* Clock.currentTimeMillis) - startMs),
    };
  });

  const fetchUsageStatsSingleFlight = Effect.fn("WrappedService.fetchUsageStatsSingleFlight")(
    function* (input: WrappedSummaryInput, key: string) {
      const existing = usageInFlight.get(key);
      if (existing !== undefined) {
        return yield* Deferred.await(existing);
      }

      const deferred = yield* Deferred.make<CachedUsageEntry, never>();
      usageInFlight.set(key, deferred);

      const entry = yield* usageService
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
          Effect.zipWith(Clock.currentTimeMillis, (summary, now): CachedUsageEntry => ({
            stats:
              summary === null
                ? emptyUsageStats("unavailable")
                : aggregateUsageSummaryForWrapped(summary),
            fetchedAtMs: now,
          })),
          Effect.tap((computed) =>
            Effect.sync(() => {
              if (computed.stats.status === "ok" || computed.stats.status === "provisional") {
                if (usageCache.size > 32) usageCache.clear();
                usageCache.set(key, computed);
              }
            }),
          ),
          Effect.tap((computed) => Deferred.succeed(deferred, computed)),
          Effect.ensuring(
            Effect.sync(() => {
              usageInFlight.delete(key);
            }),
          ),
        );

      return entry;
    },
  );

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
    const key = `${input.year}\0${input.timeZone}`;
    const maxStaleMs = input.maxStaleMs ?? DEFAULT_USAGE_CACHE_MS;
    const cached = usageCache.get(key);

    if (cached !== undefined && input.awaitRefresh !== true) {
      const ageMs = startMs - cached.fetchedAtMs;
      if (ageMs <= maxStaleMs && cached.stats.status === "ok") {
        return {
          stats: cached.stats,
          usageMs: Math.max(0, (yield* Clock.currentTimeMillis) - startMs),
        };
      }
      if (input.provisional === true) {
        // Return warm usage instantly while refreshing in the background.
        yield* Effect.forkDetach(
          fetchUsageStatsSingleFlight({ ...input, provisional: false, awaitRefresh: true }, key),
        );
        return {
          stats: { ...cached.stats, status: "provisional" as const },
          usageMs: Math.max(0, (yield* Clock.currentTimeMillis) - startMs),
        };
      }
    }

    const entry = yield* fetchUsageStatsSingleFlight(input, key);
    return {
      stats: entry.stats,
      usageMs: Math.max(0, (yield* Clock.currentTimeMillis) - startMs),
    };
  });

  const readSummary = Effect.fn("WrappedService.readSummary")(function* (
    input: WrappedSummaryInput,
  ) {
    const totalStartMs = yield* Clock.currentTimeMillis;
    const calendar = yield* Effect.try({
      try: () => getFastYearCalendar(input.year, input.timeZone),
      catch: (cause) => new WrappedReadError({ stage: "validation", cause }),
    });

    const [sqliteResult, usageResult] = yield* Effect.all(
      [readSqliteStatsCached(calendar), readUsageStats(input)],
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
