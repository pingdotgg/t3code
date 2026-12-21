import {
  WRAPPED_CONTRACT_VERSION,
  UsageDay,
  WrappedReadError,
  WrappedSummary,
  compareWrappedModelUsage,
  type UsageProviderKind,
  type UsageSummary,
  type WrappedDailyActivity,
  type WrappedDailyUsage,
  type WrappedModelUsage,
  type WrappedNotablePullRequest,
  type WrappedOrchestrationStats,
  type WrappedProjectStat,
  type WrappedProviderRelay,
  type WrappedProviderUsage,
  type WrappedSummaryInput,
  type WrappedUsageStats,
  type WrappedUsageStatus,
} from "@t3tools/contracts";
import { createWrappedMonthlyModels } from "@t3tools/shared/wrappedMerge";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as UsageService from "../usage/UsageService.ts";

const WRAPPED_DISK_CACHE_FILE_NAME = "wrapped-summary-cache-v1.json";
const MAX_PERSISTED_WRAPPED_SUMMARIES = 4;

const PersistedWrappedCacheEntry = Schema.Struct({
  key: Schema.String,
  cachedAtMs: Schema.Number,
  summary: WrappedSummary,
});
const PersistedWrappedCache = Schema.Struct({
  contractVersion: Schema.Number,
  entries: Schema.Array(PersistedWrappedCacheEntry),
});
const PersistedWrappedCacheJson = Schema.fromJsonString(PersistedWrappedCache);
const decodePersistedWrappedCache = Schema.decodeUnknownEffect(PersistedWrappedCacheJson);
const encodePersistedWrappedCache = Schema.encodeEffect(PersistedWrappedCacheJson);

const MAX_ACTIVE_TURN_SECONDS = 12 * 60 * 60;
const MAX_TOP_PROJECTS = 8;
const MAX_TOP_MODELS = 12;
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

interface ExtractedPullRequest {
  readonly key: string;
  readonly title: string | null;
  readonly repository: string | null;
  readonly number: number | null;
  readonly merged: boolean;
  readonly mergedAt: string | null;
  readonly additions: number | null;
  readonly deletions: number | null;
}

function extractPullRequestDetails(
  payload: Record<string, unknown>,
  fallbackTitle?: string,
): ReadonlyArray<ExtractedPullRequest> {
  const results: ExtractedPullRequest[] = [];
  const collect = (value: unknown) => {
    if (typeof value !== "object" || value === null) return;
    const rec = value as Record<string, unknown>;
    const url = typeof rec.url === "string" ? rec.url.trim() : "";
    const repo = typeof rec.repository === "string" ? rec.repository.trim() : "";
    const num = typeof rec.number === "number" && Number.isInteger(rec.number) ? rec.number : null;
    let key = "";
    if (repo.length > 0 && num !== null) {
      const host =
        typeof rec.host === "string" && rec.host.trim().length > 0 ? rec.host.trim() : "github.com";
      key = `${host}/${repo}#${num}`;
    } else if (url.length > 0) {
      key = url;
    }
    if (!key) return;
    const snap =
      typeof rec.snapshot === "object" && rec.snapshot !== null
        ? (rec.snapshot as Record<string, unknown>)
        : rec;
    const rawTitle =
      typeof snap.title === "string" && snap.title.trim().length > 0
        ? snap.title.trim()
        : typeof rec.title === "string" && rec.title.trim().length > 0
          ? rec.title.trim()
          : fallbackTitle?.trim() || null;
    const state = typeof snap.state === "string" ? snap.state.toLowerCase() : "";
    const mergedAt = typeof snap.mergedAt === "string" ? snap.mergedAt : null;
    const merged = state === "merged" || mergedAt !== null;
    const additions =
      typeof snap.additions === "number" && Number.isFinite(snap.additions) ? snap.additions : null;
    const deletions =
      typeof snap.deletions === "number" && Number.isFinite(snap.deletions) ? snap.deletions : null;
    results.push({
      key,
      title: rawTitle,
      repository: repo.length > 0 ? repo : null,
      number: num,
      merged,
      mergedAt,
      additions,
      deletions,
    });
  };
  if (Array.isArray(payload.pullRequests)) {
    for (const item of payload.pullRequests) collect(item);
  }
  collect(payload.linkedPullRequest);
  collect(payload.branchPullRequest);
  return results;
}

function normalizeProviderKind(raw: string | null | undefined): UsageProviderKind | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower.includes("claude")) return "claude";
  if (lower.includes("codex") || lower.includes("openai")) return "codex";
  if (lower.includes("cursor")) return "cursor";
  if (lower.includes("antigravity") || lower.includes("gemini")) return "antigravity";
  if (lower.includes("grok")) return "grok";
  if (lower.includes("opencode")) return "opencode";
  if (
    lower === "pi" ||
    lower.startsWith("pi-") ||
    lower.startsWith("pi/") ||
    lower.startsWith("pi:")
  )
    return "pi";
  if (lower.includes("muse")) return "muse";
  return null;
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
  const monthlyModels = createWrappedMonthlyModels();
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
    monthlyModels.addBucket(bucket, bucketTokens);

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
    .toSorted(compareWrappedModelUsage)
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
    monthlyModels: monthlyModels.values(),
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

interface CheckpointAggRow {
  readonly linesAdded: number;
  readonly linesDeleted: number;
  readonly filesEdited: number;
}

interface PromptSignalAggRow {
  readonly humanPrompts: number;
  readonly agentPrompts: number;
  readonly mobilePrompts: number;
  readonly liveSteers: number;
}

interface RelayRow {
  readonly fromProvider: string | null;
  readonly toProvider: string | null;
  readonly count: number;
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
      checkpointAggRows,
      promptSignalRows,
      maxFanOutRows,
      rollbackCountRows,
      relayRows,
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
          AND (
            (created_at >= ${utcStart} AND created_at < ${utcEnd})
            OR thread_id IN (
              SELECT DISTINCT thread_id
              FROM orchestration_v2_projection_runs
              WHERE requested_at >= ${utcStart}
                AND requested_at < ${utcEnd}
            )
          )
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
      // Uses covering index orchestration_v2_projection_turn_items_thread_type_idx(thread_id, type, status)
      // to avoid heap-page seeks across 100k+ turn items.
      sql<KeyedCountRow>`
        SELECT ti.type AS "key", COUNT(*) AS "count"
        FROM orchestration_v2_projection_threads t
        INNER JOIN orchestration_v2_projection_turn_items ti
          ON ti.thread_id = t.thread_id
        WHERE t.deleted_at IS NULL
          AND t.thread_id IN (
            SELECT DISTINCT thread_id
            FROM orchestration_v2_projection_runs
            WHERE requested_at >= ${utcStart}
              AND requested_at < ${utcEnd}
          )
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
        CROSS JOIN orchestration_v2_projection_runs r
          ON r.run_id = p.run_id
        INNER JOIN orchestration_v2_projection_threads t
          ON t.thread_id = p.thread_id
        WHERE t.deleted_at IS NULL
          AND r.requested_at >= ${utcStart}
          AND r.requested_at < ${utcEnd}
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
      // Aggregate checkpoint diff totals from payload_json.files with a 50k/checkpoint outlier cap.
      sql<CheckpointAggRow>`
        SELECT
          COALESCE(SUM(MIN(cp_add, 50000)), 0) AS "linesAdded",
          COALESCE(SUM(MIN(cp_del, 50000)), 0) AS "linesDeleted",
          COALESCE(SUM(cp_files), 0) AS "filesEdited"
        FROM (
          SELECT
            COALESCE(SUM(CAST(json_extract(f.value, '$.additions') AS INTEGER)), 0) AS cp_add,
            COALESCE(SUM(CAST(json_extract(f.value, '$.deletions') AS INTEGER)), 0) AS cp_del,
            COUNT(*) AS cp_files
          FROM orchestration_v2_projection_checkpoints c,
               json_each(c.payload_json, '$.files') f
          WHERE c.status = 'ready'
            AND c.captured_at >= ${utcStart}
            AND c.captured_at < ${utcEnd}
            AND instr(c.payload_json, '"files":[{') > 0
          GROUP BY c.checkpoint_id
        )
      `,
      // Distinguish human prompts vs agent-to-agent prompts, mobile prompts, and live steers.
      // Join via thread_id + type='user_message' so SQLite uses the partial user_message/thread_type
      // index instead of scanning every tool-output row per run_id across the heap.
      sql<PromptSignalAggRow>`
        SELECT
          COALESCE(SUM(CASE WHEN instr(ti.payload_json, '"createdBy":"agent"') = 0 THEN 1 ELSE 0 END), 0) AS "humanPrompts",
          COALESCE(SUM(CASE WHEN instr(ti.payload_json, '"createdBy":"agent"') > 0 THEN 1 ELSE 0 END), 0) AS "agentPrompts",
          COALESCE(SUM(CASE WHEN instr(ti.payload_json, '"creationSource":"mobile"') > 0 THEN 1 ELSE 0 END), 0) AS "mobilePrompts",
          COALESCE(SUM(CASE WHEN instr(ti.payload_json, '"inputIntent":"steer"') > 0 OR instr(ti.payload_json, '"inputIntent":"promoted_queued_to_steer"') > 0 THEN 1 ELSE 0 END), 0) AS "liveSteers"
        FROM orchestration_v2_projection_threads t
        INNER JOIN orchestration_v2_projection_turn_items ti
          ON ti.thread_id = t.thread_id
        WHERE t.deleted_at IS NULL
          AND ti.type = 'user_message'
          AND ti.updated_at >= ${utcStart}
          AND ti.updated_at < ${utcEnd}
          AND t.thread_id IN (
            SELECT DISTINCT thread_id
            FROM orchestration_v2_projection_runs
            WHERE requested_at >= ${utcStart}
              AND requested_at < ${utcEnd}
          )
      `,
      // Widest subagent fan-out from a single run.
      sql<CountRow>`
        SELECT COALESCE(MAX(cnt), 0) AS "count"
        FROM (
          SELECT COUNT(*) AS cnt
          FROM orchestration_v2_projection_subagents
          WHERE run_id IS NOT NULL
            AND updated_at >= ${utcStart}
            AND updated_at < ${utcEnd}
          GROUP BY run_id
        )
      `,
      // Time-travel checkpoint rollbacks.
      sql<CountRow>`
        SELECT COUNT(*) AS "count"
        FROM orchestration_v2_events
        WHERE event_type = 'checkpoint.rollback-requested'
          AND occurred_at >= ${utcStart}
          AND occurred_at < ${utcEnd}
      `,
      // Real cross-provider handoffs from context transfers.
      sql<RelayRow>`
        SELECT
          source_provider AS "fromProvider",
          target_provider AS "toProvider",
          COUNT(*) AS "count"
        FROM orchestration_v2_projection_context_transfers
        WHERE updated_at >= ${utcStart}
          AND updated_at < ${utcEnd}
          AND source_provider IS NOT NULL
          AND target_provider IS NOT NULL
          AND source_provider != target_provider
        GROUP BY source_provider, target_provider
        ORDER BY COUNT(*) DESC
        LIMIT 8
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

    const distinctPrs = new Map<string, ExtractedPullRequest>();
    const threadMeta = new Map<string, { projectId: string; title: string; isSubagent: boolean }>();
    const projectStats = new Map<string, { threads: number; runs: number }>();
    const dailyThreads = new Int32Array(dayCount);
    const dailyRuns = new Int32Array(dayCount);
    const monthlySubagentThreadsTyped = new Int32Array(12);

    for (let i = 0; i < threadRows.length; i++) {
      const row = threadRows[i]!;
      const isSubagent = row.relationship === "subagent" || row.hasDelegatedFrom === 1;
      const isFork = row.relationship === "fork";

      // Always populate metadata so runs on threads created in prior years keep their project/subagent info.
      threadMeta.set(row.threadId, {
        projectId: row.projectId,
        title: row.title,
        isSubagent,
      });

      const createdMs = Date.parse(row.createdAt);
      const packed = toLocalPacked(createdMs);
      if (packed < 0) continue;

      if (isSubagent) {
        subagentThreads += 1;
        const dayStr = calendar.dayStrings[packed >> 11];
        if (dayStr) {
          const monthIdx = Number(dayStr.slice(5, 7)) - 1;
          if (monthIdx >= 0 && monthIdx < 12) {
            monthlySubagentThreadsTyped[monthIdx] =
              (monthlySubagentThreadsTyped[monthIdx] ?? 0) + 1;
          }
        }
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
          const prs = extractPullRequestDetails(prPayload, row.title);
          if (prs.length > 0) {
            threadsWithPullRequests += 1;
            for (let k = 0; k < prs.length; k++) {
              const pr = prs[k]!;
              const prev = distinctPrs.get(pr.key);
              if (
                prev === undefined ||
                (pr.merged && !prev.merged) ||
                (pr.additions !== null && prev.additions === null) ||
                (pr.title !== null && prev.title === null)
              ) {
                distinctPrs.set(pr.key, pr);
              }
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
      const meta = threadMeta.get(row.threadId);
      if (meta === undefined) continue;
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

      const isSubagent = meta.isSubagent;
      const dayIdx = packed >> 11;
      const minuteOfDay = packed & 0x7ff;
      const hour = (minuteOfDay / 60) | 0;
      if (!isSubagent) {
        hourlyRunsTyped[hour] = (hourlyRunsTyped[hour] ?? 0) + 1;
        minuteHistogram[minuteOfDay] = (minuteHistogram[minuteOfDay] ?? 0) + 1;
      }
      dailyRuns[dayIdx] = (dailyRuns[dayIdx] ?? 0) + 1;

      runsPerThread.set(row.threadId, (runsPerThread.get(row.threadId) ?? 0) + 1);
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
    let prevSweepTs = -1;
    let wallClockActiveMs = 0;
    let sweepAgentMs = 0;
    const hourAgentMs = new Map<number, number>();
    for (let i = 0; i < sweepLen; i++) {
      const key = activeSweep[i]!;
      const code = key % 4;
      const ts = (key - code) / 4;
      const activeTotal = activeThreads + activeSubagents;
      if (prevSweepTs >= 0 && ts > prevSweepTs && activeTotal > 0) {
        const dt = ts - prevSweepTs;
        wallClockActiveMs += dt;
        sweepAgentMs += dt * activeTotal;
        // Distribute active agent-ms across UTC clock hours for busiest-hour detection.
        let cursor = prevSweepTs;
        while (cursor < ts) {
          const hrBucket = Math.floor(cursor / 3_600_000);
          const nextBoundary = (hrBucket + 1) * 3_600_000;
          const segEnd = Math.min(ts, nextBoundary);
          hourAgentMs.set(
            hrBucket,
            (hourAgentMs.get(hrBucket) ?? 0) + (segEnd - cursor) * activeTotal,
          );
          cursor = segEnd;
        }
      }
      prevSweepTs = ts;
      const delta = code >= 2 ? 1 : -1;
      if ((code & 1) === 1) activeSubagents += delta;
      else activeThreads += delta;
      const total = activeThreads + activeSubagents;
      if (total > peakConcurrentAgents) {
        peakConcurrentAgents = total;
        peakConcurrentThreads = activeThreads;
        peakConcurrentSubagents = activeSubagents;
        peakConcurrentTs = ts;
      }
    }
    const peakConcurrentAt =
      peakConcurrentTs >= 0 ? DateTime.formatIso(DateTime.makeUnsafe(peakConcurrentTs)) : null;
    let busiestHourBucket = -1;
    let busiestHourMs = 0;
    for (const [hrBucket, ms] of hourAgentMs.entries()) {
      if (ms > busiestHourMs) {
        busiestHourMs = ms;
        busiestHourBucket = hrBucket;
      }
    }
    const busiestHourAgentSeconds = Math.round(busiestHourMs / 1000);
    const busiestHourAt =
      busiestHourBucket >= 0
        ? DateTime.formatIso(DateTime.makeUnsafe(busiestHourBucket * 3_600_000))
        : null;

    let mergedPullRequests = 0;
    let netDeletingPullRequests = 0;
    const monthlyMergedPrsTyped = new Int32Array(12);
    const notablePrCandidates: WrappedNotablePullRequest[] = [];
    for (const pr of distinctPrs.values()) {
      if (!pr.merged) continue;
      if (pr.mergedAt !== null) {
        const mergedMs = Date.parse(pr.mergedAt);
        if (
          Number.isFinite(mergedMs) &&
          (mergedMs < calendar.yearStartUtcMs || mergedMs >= calendar.yearEndUtcMs)
        ) {
          continue;
        }
        if (Number.isFinite(mergedMs)) {
          const packedMerged = toLocalPacked(mergedMs);
          const dayStr = packedMerged >= 0 ? calendar.dayStrings[packedMerged >> 11] : undefined;
          if (dayStr) {
            const monthIdx = Number(dayStr.slice(5, 7)) - 1;
            if (monthIdx >= 0 && monthIdx < 12) {
              monthlyMergedPrsTyped[monthIdx] = (monthlyMergedPrsTyped[monthIdx] ?? 0) + 1;
            }
          }
        }
      }
      mergedPullRequests += 1;
      if (pr.additions !== null && pr.deletions !== null && pr.deletions > pr.additions) {
        netDeletingPullRequests += 1;
      }
      if (pr.title && pr.title.trim().length > 0) {
        notablePrCandidates.push({
          title: pr.title.trim(),
          repository: pr.repository,
          number: pr.number,
          linesAdded: Math.max(0, Math.round(pr.additions ?? 0)),
          linesDeleted: Math.max(0, Math.round(pr.deletions ?? 0)),
          mergedAt: pr.mergedAt,
        });
      }
    }
    const notablePullRequests = notablePrCandidates
      .toSorted(
        (a, b) =>
          b.linesAdded + b.linesDeleted - (a.linesAdded + a.linesDeleted) ||
          (b.mergedAt ?? "").localeCompare(a.mergedAt ?? ""),
      )
      .slice(0, 6);

    const relayMap = new Map<string, WrappedProviderRelay>();
    for (const row of relayRows) {
      const from = normalizeProviderKind(row.fromProvider);
      const to = normalizeProviderKind(row.toProvider);
      if (!from || !to || from === to) continue;
      const relayKey = `${from}->${to}`;
      const existing = relayMap.get(relayKey);
      const count = Number(row.count);
      relayMap.set(relayKey, { from, to, count: (existing?.count ?? 0) + count });
    }
    const providerRelays = Array.from(relayMap.values())
      .toSorted((a, b) => b.count - a.count)
      .slice(0, 6);

    const checkpointAgg = checkpointAggRows[0];
    const promptSignal = promptSignalRows[0];

    // Exact median from O(1440) minute histogram — avoids O(N log N) sort over 100k+ timestamps.
    let medianPromptMinute: number | null = null;
    let humanRunCount = 0;
    for (let m = 0; m < 1440; m++) {
      humanRunCount += minuteHistogram[m]!;
    }
    if (humanRunCount > 0) {
      const targetIndex = Math.floor(humanRunCount / 2);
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
    // Normalize wall-clock active seconds against activeAgentSeconds using the sweep's exact
    // parallelism ratio so activeAgentSeconds / wallClockActiveSeconds is apples-to-apples.
    const wallClockActiveSeconds =
      sweepAgentMs > 0 && activeAgentSeconds > 0
        ? Math.max(1, Math.round((activeAgentSeconds * wallClockActiveMs) / sweepAgentMs))
        : Math.round(wallClockActiveMs / 1000);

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
      humanPrompts: Number(promptSignal?.humanPrompts ?? 0),
      agentPrompts: Number(promptSignal?.agentPrompts ?? 0),
      mobilePrompts: Number(promptSignal?.mobilePrompts ?? 0),
      liveSteers: Number(promptSignal?.liveSteers ?? 0),
      maxSubagentFanOut: Number(maxFanOutRows[0]?.count ?? 0),
      failedCommands: 0,
      rollbacks: Number(rollbackCountRows[0]?.count ?? 0),
      usageLimitHits: 0,
      wallClockActiveSeconds,
      busiestHourAgentSeconds,
      busiestHourAt,
      providerRelays,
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
        mergedPullRequests,
        netDeletingPullRequests,
        linesAdded: Number(checkpointAgg?.linesAdded ?? 0),
        linesDeleted: Number(checkpointAgg?.linesDeleted ?? 0),
        filesEdited: Number(checkpointAgg?.filesEdited ?? 0),
        threadsWithPullRequests,
        workflowRuns: Number(workflowCountRows[0]?.count ?? 0),
        scheduledTaskRuns: Number(scheduledTaskCountRows[0]?.count ?? 0),
        notablePullRequests,
        monthlyMergedPullRequests: Array.from(monthlyMergedPrsTyped),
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
      monthlySubagentThreads: Array.from(monthlySubagentThreadsTyped),
    };

    return stats;
  });

  const usageCache = new Map<
    string,
    { readonly cachedAtMs: number; readonly stats: WrappedUsageStats }
  >();
  const inFlightUsage = new Map<string, Effect.Effect<WrappedUsageStats>>();
  const USAGE_CACHE_TTL_MS = 10 * 60_000;

  const readUsageStats = Effect.fn("WrappedService.readUsageStats")(function* (
    cacheKey: string,
    input: WrappedSummaryInput,
  ) {
    if (input.includeUsage === false) {
      return {
        stats: emptyUsageStats("skipped"),
        usageMs: 0,
      };
    }

    const startMs = yield* Clock.currentTimeMillis;
    const maxAgeMs =
      input.maxStaleMs !== undefined
        ? Math.min(input.maxStaleMs, USAGE_CACHE_TTL_MS)
        : USAGE_CACHE_TTL_MS;
    const cached = usageCache.get(cacheKey);
    if (cached && maxAgeMs > 0 && startMs - cached.cachedAtMs <= maxAgeMs) {
      return {
        stats: cached.stats,
        usageMs: 0,
      };
    }

    const flightKey = `${cacheKey}:${input.provisional === true ? "p" : "s"}`;
    let pending = inFlightUsage.get(flightKey);
    if (!pending) {
      const compute = usageService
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
          Effect.map((summary) =>
            summary === null
              ? emptyUsageStats("unavailable")
              : aggregateUsageSummaryForWrapped(summary),
          ),
          Effect.tap((stats) =>
            stats.status === "ok"
              ? Clock.currentTimeMillis.pipe(
                  Effect.map((doneMs) => {
                    usageCache.set(cacheKey, { cachedAtMs: doneMs, stats });
                  }),
                )
              : Effect.void,
          ),
          Effect.ensuring(
            Effect.sync(() => {
              inFlightUsage.delete(flightKey);
            }),
          ),
        );
      pending = yield* Effect.cached(compute);
      inFlightUsage.set(flightKey, pending);
    }

    const stats = yield* pending;
    const doneMs = yield* Clock.currentTimeMillis;
    return {
      stats,
      usageMs: Math.max(0, doneMs - startMs),
    };
  });

  const sqliteCache = new Map<
    string,
    { readonly cachedAtMs: number; readonly stats: WrappedOrchestrationStats }
  >();
  const inFlightSqlite = new Map<
    string,
    Effect.Effect<WrappedOrchestrationStats, WrappedReadError>
  >();
  const SQLITE_CACHE_TTL_MS = 10 * 60_000;
  const summaryCache = new Map<
    string,
    { readonly cachedAtMs: number; readonly summary: WrappedSummary }
  >();
  const inFlightSummary = new Map<string, Effect.Effect<WrappedSummary, WrappedReadError>>();
  const scope = yield* Scope.Scope;
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystemOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOpt = yield* Effect.serviceOption(Path.Path);
  const diskCachePath =
    Option.isSome(serverConfigOpt) && Option.isSome(fileSystemOpt) && Option.isSome(pathOpt)
      ? pathOpt.value.join(serverConfigOpt.value.stateDir, WRAPPED_DISK_CACHE_FILE_NAME)
      : null;

  // Hydrate disk-backed summary cache on startup so even the first request after restart is <1ms.
  if (diskCachePath && Option.isSome(fileSystemOpt)) {
    const fs = fileSystemOpt.value;
    yield* fs.readFileString(diskCachePath).pipe(
      Effect.flatMap(decodePersistedWrappedCache),
      Effect.tap((persisted) =>
        Effect.sync(() => {
          if (persisted.contractVersion !== WRAPPED_CONTRACT_VERSION) return;
          for (const entry of persisted.entries) {
            summaryCache.set(entry.key, {
              cachedAtMs: entry.cachedAtMs,
              summary: { ...entry.summary, timingsMs: { sqliteMs: 0, usageMs: 0, totalMs: 0 } },
            });
          }
        }),
      ),
      Effect.ignore,
    );
  }

  let persistScheduled = false;
  const scheduleDiskPersist = Effect.fn("WrappedService.scheduleDiskPersist")(function* () {
    if (!diskCachePath || !Option.isSome(fileSystemOpt) || persistScheduled) return;
    persistScheduled = true;
    const fs = fileSystemOpt.value;
    yield* Effect.sleep("1 second").pipe(
      Effect.andThen(
        Effect.suspend(() => {
          persistScheduled = false;
          const entries = Array.from(summaryCache.entries())
            .sort((a, b) => b[1].cachedAtMs - a[1].cachedAtMs)
            .slice(0, MAX_PERSISTED_WRAPPED_SUMMARIES)
            .map(([key, value]) => ({
              key,
              cachedAtMs: value.cachedAtMs,
              summary: value.summary,
            }));
          const tmpPath = `${diskCachePath}.tmp`;
          return encodePersistedWrappedCache({
            contractVersion: WRAPPED_CONTRACT_VERSION,
            entries,
          }).pipe(
            Effect.flatMap((payload) => fs.writeFileString(tmpPath, payload)),
            Effect.andThen(fs.rename(tmpPath, diskCachePath)),
          );
        }),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );
  });

  const getOrComputeSqliteStats = Effect.fn("WrappedService.getOrComputeSqliteStats")(function* (
    cacheKey: string,
    calendar: FastYearCalendar,
    maxStaleMs: number | undefined,
  ) {
    const sqliteStartMs = yield* Clock.currentTimeMillis;
    const cached = sqliteCache.get(cacheKey);
    const maxAgeMs =
      maxStaleMs !== undefined ? Math.min(maxStaleMs, SQLITE_CACHE_TTL_MS) : SQLITE_CACHE_TTL_MS;
    if (cached && maxAgeMs > 0 && sqliteStartMs - cached.cachedAtMs <= maxAgeMs) {
      return {
        stats: cached.stats,
        sqliteMs: 0,
      };
    }
    let pending = inFlightSqlite.get(cacheKey);
    if (!pending) {
      const compute = computeSqliteStats(calendar).pipe(
        Effect.tap((stats) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((doneMs) => {
              sqliteCache.set(cacheKey, { cachedAtMs: doneMs, stats });
            }),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            inFlightSqlite.delete(cacheKey);
          }),
        ),
      );
      pending = yield* Effect.cached(compute);
      inFlightSqlite.set(cacheKey, pending);
    }
    const stats = yield* pending;
    return {
      stats,
      sqliteMs: Math.max(0, (yield* Clock.currentTimeMillis) - sqliteStartMs),
    };
  });

  const computeSummary = Effect.fn("WrappedService.computeSummary")(function* (
    input: WrappedSummaryInput,
    cacheKey: string,
    summaryKey: string,
  ) {
    const totalStartMs = yield* Clock.currentTimeMillis;
    const calendar = yield* Effect.try({
      try: () => getFastYearCalendar(input.year, input.timeZone),
      catch: (cause) => new WrappedReadError({ stage: "validation", cause }),
    });

    const [sqliteResult, usageResult] = yield* Effect.all(
      [
        getOrComputeSqliteStats(cacheKey, calendar, input.maxStaleMs),
        readUsageStats(cacheKey, input),
      ],
      { concurrency: 2 },
    );

    const doneMs = yield* Clock.currentTimeMillis;
    const totalMs = Math.max(0, doneMs - totalStartMs);
    const generatedAt = DateTime.formatIso(yield* DateTime.now);
    const summary = {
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

    if (input.includeUsage === false || usageResult.stats.status === "ok") {
      summaryCache.set(summaryKey, {
        cachedAtMs: doneMs,
        summary: {
          ...summary,
          timingsMs: { sqliteMs: 0, usageMs: 0, totalMs: 0 },
        },
      });
      yield* scheduleDiskPersist();
    }

    return summary;
  });

  const getOrComputeSummary = Effect.fn("WrappedService.getOrComputeSummary")(function* (
    input: WrappedSummaryInput,
    cacheKey: string,
    summaryKey: string,
  ) {
    const flightKey = `${summaryKey}:${input.maxStaleMs === 0 ? "fresh" : "std"}`;
    let pending = inFlightSummary.get(flightKey);
    if (!pending) {
      const compute = computeSummary(input, cacheKey, summaryKey).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inFlightSummary.delete(flightKey);
          }),
        ),
      );
      pending = yield* Effect.cached(compute);
      inFlightSummary.set(flightKey, pending);
    }
    return yield* pending;
  });

  const readSummary = Effect.fn("WrappedService.readSummary")(function* (
    input: WrappedSummaryInput,
  ) {
    const totalStartMs = yield* Clock.currentTimeMillis;
    const cacheKey = `${input.year}:${input.timeZone}`;
    const summaryKey = `${cacheKey}:${input.includeUsage === false ? "no-usage" : "usage"}`;
    const maxAgeMs =
      input.maxStaleMs !== undefined
        ? Math.min(input.maxStaleMs, SQLITE_CACHE_TTL_MS)
        : SQLITE_CACHE_TTL_MS;
    const cachedSummary = summaryCache.get(summaryKey);
    if (cachedSummary && maxAgeMs > 0) {
      if (totalStartMs - cachedSummary.cachedAtMs <= maxAgeMs) {
        return cachedSummary.summary;
      }
      // Stale-while-revalidate: serve cached summary in <1ms and refresh in the background.
      yield* getOrComputeSummary(
        { ...input, maxStaleMs: 0, awaitRefresh: false },
        cacheKey,
        summaryKey,
      ).pipe(Effect.ignore, Effect.forkIn(scope));
      return cachedSummary.summary;
    }

    return yield* getOrComputeSummary(input, cacheKey, summaryKey);
  });

  // Pre-warm the current year's summary in the background so opening Wrapped hits cache immediately.
  yield* Effect.forkScoped(
    Effect.sleep("3 seconds").pipe(
      Effect.andThen(DateTime.now),
      Effect.flatMap((now) =>
        readSummary({
          year: DateTime.getPartUtc(now, "year"),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          provisional: false,
          awaitRefresh: false,
          maxStaleMs: SQLITE_CACHE_TTL_MS,
        }),
      ),
      Effect.ignore,
    ),
  );

  return WrappedService.of({ readSummary });
});

export const layer = Layer.effect(WrappedService, make);
