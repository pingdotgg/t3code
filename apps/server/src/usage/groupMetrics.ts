import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  UsageReadError,
  type DailyRunCount,
  type GroupHourlyBurn,
  type GroupMetricsInput,
  type GroupMetricsReport,
  type GroupModelMetric,
  type GroupSubscriptionShare,
  type GroupThreadMetric,
  type GroupTokenTotals,
  type GroupUsageMetric,
  type HourlyBurnBucket,
  type QuotaPoolPace,
} from "@t3tools/contracts/usage";
import { classifyQuotaPoolKey, computePoolPace } from "@t3tools/shared/groupMetrics";
import {
  resolveSubscriptionMonthlyPriceUsd,
  subscriptionWindowKind,
} from "@t3tools/shared/usageQuotaEfficiency";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  collectLiveWindowTargets,
  hasSharedDirConflict,
  providerIdentity,
  resolveTargetOwner,
  sourcesMissingForRange,
  type QuotaEfficiencyAttributionDeps,
} from "./quotaEfficiencyAttribution.ts";
import { identitiesConflict } from "./UsageQuotaHistoryService.ts";
import type { UsageAttributedRecord } from "./UsageService.ts";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_LOOKBACK_DAYS = 31;
const BURN_HOURS = 6;

interface ThreadRow {
  readonly thread_id: string;
  readonly project_id: string | null;
  readonly title: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly group_id: string | null;
  readonly group_name: string | null;
  readonly snoozed_until: string | null;
  readonly status: string | null;
  readonly default_provider: string | null;
  readonly provider_instance_id: string | null;
}

interface ProviderThreadRow {
  readonly thread_id: string;
  readonly driver: string | null;
  readonly provider_instance_id: string | null;
  readonly native_id: string | null;
}

interface SubagentRow {
  readonly thread_id: string;
  readonly provider_instance_id: string | null;
  readonly native_id: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly updated_at: string;
}

interface RunRow {
  readonly thread_id: string;
  readonly status: string;
  readonly requested_at: string;
  readonly completed_at: string | null;
  readonly provider: string;
  readonly provider_instance_id: string | null;
  readonly model: string | null;
}

interface ProviderTurnRow {
  readonly thread_id: string;
  readonly status: string;
  readonly started_at: string | null;
  readonly completed_at: string | null;
}

interface SessionSpan {
  readonly threadId: string;
  readonly instanceId: ProviderInstanceId;
  readonly nativeId: string;
  readonly startedMs: number;
  readonly completedMs: number | null;
}

interface PoolSpec {
  readonly scopeTargetKey: string;
  readonly driver: string;
  readonly usageProvider: string;
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly poolKey: string;
  readonly label: string;
  readonly windowId: string;
  readonly windowKind: "weekly" | "monthly" | "session";
  readonly usedPercent: number | null;
  readonly remainingPercent: number | null;
  readonly resetsAt: string | null;
  readonly windowDurationMins: number | null;
  readonly monthlyUsd: number | null;
  readonly snapshots: ReadonlyArray<{
    readonly observedAt: string;
    readonly usedPercent: number;
    readonly cycleId: number;
  }>;
  readonly partial: boolean;
  readonly stale: boolean;
}

function finiteNonNegative(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function parseMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isoFromMs(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function dayKeyInZone(ms: number, zone: DateTime.TimeZone): string {
  const local = DateTime.toParts(DateTime.setZone(DateTime.makeUnsafe(ms), zone));
  const m = String(local.month).padStart(2, "0");
  const d = String(local.day).padStart(2, "0");
  return `${local.year}-${m}-${d}`;
}

function buildDayKeys(
  nowMs: number,
  windowDays: number,
  zone: DateTime.TimeZone,
): {
  readonly days: string[];
  readonly todayKey: string;
  readonly windowStartMs: number;
  readonly todayStartMs: number;
} {
  const nowLocal = DateTime.setZone(DateTime.makeUnsafe(nowMs), zone);
  const days: string[] = [];
  for (let i = windowDays - 1; i >= 0; i -= 1) {
    const start = DateTime.startOf(DateTime.subtract(nowLocal, { days: i }), "day");
    days.push(dayKeyInZone(DateTime.toEpochMillis(start), zone));
  }
  const todayStartMs = DateTime.toEpochMillis(DateTime.startOf(nowLocal, "day"));
  const windowStartMs = DateTime.toEpochMillis(
    DateTime.startOf(DateTime.subtract(nowLocal, { days: windowDays - 1 }), "day"),
  );
  return { days, todayKey: days[days.length - 1]!, windowStartMs, todayStartMs };
}

function poolDisplayLabel(driver: string, poolKey: string, windowLabel?: string): string {
  if (windowLabel && windowLabel.trim().length > 0) return windowLabel.trim();
  const normalized = driver.trim().toLowerCase();
  if (normalized === "antigravity" || normalized === "antigravity-cli") {
    if (poolKey === "gemini") return "Antigravity · Gemini";
    if (poolKey === "3p") return "Antigravity · Claude / GPT";
  }
  const capitalized = driver.charAt(0).toUpperCase() + driver.slice(1);
  return poolKey === "default" ? capitalized : `${capitalized} · ${poolKey}`;
}

function emptyBurnBuckets(hourStarts: readonly number[]): Array<{
  bucketStart: string;
  percentBurned: number;
  apiCostUsd: number;
}> {
  return hourStarts.map((ms) => ({
    bucketStart: isoFromMs(ms),
    percentBurned: 0,
    apiCostUsd: 0,
  }));
}

function hourBucketIndex(timestampMs: number, hourStarts: readonly number[]): number {
  const first = hourStarts[0];
  if (first === undefined || timestampMs < first) return -1;
  const idx = Math.floor((timestampMs - first) / HOUR_MS);
  return idx >= 0 && idx < hourStarts.length ? idx : -1;
}

function safeModelPoolKey(driver: string, model: string): string {
  return classifyQuotaPoolKey(driver, model);
}

function isThreadRecordMatch(
  record: UsageAttributedRecord,
  spans: readonly SessionSpan[],
): string[] {
  const matched = new Set<string>();
  for (const span of spans) {
    if (
      !record.instanceIds.includes(span.instanceId) ||
      record.timestampMs < span.startedMs ||
      (span.completedMs !== null && record.timestampMs > span.completedMs)
    ) {
      continue;
    }
    matched.add(span.threadId);
  }
  return [...matched];
}

function sumTokens(
  records: ReadonlyArray<{
    readonly input: number;
    readonly cached: number;
    readonly output: number;
    readonly reasoning: number;
  }>,
): GroupTokenTotals {
  let input = 0;
  let cached = 0;
  let output = 0;
  let reasoning = 0;
  for (const r of records) {
    input += finiteNonNegative(r.input);
    cached += finiteNonNegative(r.cached);
    output += finiteNonNegative(r.output);
    reasoning += finiteNonNegative(r.reasoning);
  }
  return { input, cached, output, reasoning };
}

function scanError(detail: string) {
  return (cause: unknown) => new UsageReadError({ reason: "scanFailed", detail, cause });
}

function poolWindowRank(kind: "weekly" | "monthly" | "session"): number {
  if (kind === "monthly") return 3;
  if (kind === "weekly") return 2;
  return 1;
}

function buildSubscriptionWindowKind(
  windowKind: string,
  durationMins: number | null | undefined,
): "weekly" | "monthly" | "session" {
  const sub = subscriptionWindowKind(
    windowKind as Parameters<typeof subscriptionWindowKind>[0],
    durationMins ?? 0,
  );
  if (sub === "monthly") return "monthly";
  if (sub === "weekly") return "weekly";
  return "session";
}

function estimateShareUsd(percent: number, monthlyUsd: number | null): number | null {
  if (monthlyUsd === null || !Number.isFinite(monthlyUsd) || monthlyUsd < 0) return null;
  if (!Number.isFinite(percent) || percent < 0) return null;
  return (monthlyUsd * percent) / 100;
}

/**
 * Computes batched group and per-thread metrics, dual-pool pace (splitting Antigravity
 * Gemini vs 3p Claude/GPT), API spend, subscription shares, 7d/window runs, and 6h burn
 * attribution in one round trip so Group Detail opens with zero N+1 RPCs.
 */
export const readGroupMetrics = Effect.fn("groupMetrics.readGroupMetrics")(function* (
  input: GroupMetricsInput,
  deps: QuotaEfficiencyAttributionDeps & { readonly sql: SqlClient.SqlClient },
): Effect.fn.Return<GroupMetricsReport, UsageReadError> {
  const nowMs = yield* Clock.currentTimeMillis;
  const windowDays = Math.min(90, Math.max(1, input.windowDays ?? 7));
  const rawTimeZone = input.timeZone?.trim() || "UTC";
  const resolvedZone = Option.getOrElse(DateTime.zoneMakeNamed(rawTimeZone), () =>
    DateTime.zoneMakeOffset(0),
  );
  const timeZone = Option.isSome(DateTime.zoneMakeNamed(rawTimeZone)) ? rawTimeZone : "UTC";
  const { days, todayKey, windowStartMs, todayStartMs } = buildDayKeys(
    nowMs,
    windowDays,
    resolvedZone,
  );
  const hourEndMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS + HOUR_MS;
  const hourStarts = Array.from(
    { length: BURN_HOURS },
    (_, idx) => hourEndMs - (BURN_HOURS - idx) * HOUR_MS,
  );
  const lookbackStartMs = Math.min(windowStartMs, nowMs - BURN_HOURS * HOUR_MS);
  const historySinceMs = Math.max(
    nowMs - MAX_LOOKBACK_DAYS * DAY_MS,
    Math.min(lookbackStartMs, nowMs - 14 * DAY_MS),
  );

  const partialReasons: string[] = [];

  const [threads, providerThreads, subagents, runs, turns] = yield* Effect.all([
    deps.sql<ThreadRow>`
      SELECT
        t.thread_id,
        t.project_id,
        t.title,
        t.created_at,
        t.updated_at,
        CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.group.id') END AS group_id,
        CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.group.name') END AS group_name,
        CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.snoozedUntil') END AS snoozed_until,
        CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.status') END AS status,
        t.default_provider,
        t.provider_instance_id
      FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
    `.pipe(Effect.mapError(scanError("Active threads could not be read."))),
    deps.sql<ProviderThreadRow>`
      SELECT
        p.thread_id,
        p.driver,
        p.provider_instance_id,
        CASE WHEN json_valid(p.payload_json) THEN json_extract(p.payload_json, '$.nativeThreadRef.nativeId') END AS native_id
      FROM orchestration_v2_projection_provider_threads p
      JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
    `.pipe(Effect.mapError(scanError("Provider thread sessions could not be read."))),
    deps.sql<SubagentRow>`
      SELECT
        s.thread_id,
        coalesce(p.provider_instance_id, s.provider_instance_id) AS provider_instance_id,
        CASE
          WHEN s.started_at IS NOT NULL AND json_valid(p.payload_json)
            THEN json_extract(p.payload_json, '$.nativeThreadRef.nativeId')
        END AS native_id,
        s.started_at,
        s.completed_at,
        s.updated_at
      FROM orchestration_v2_projection_subagents s
      JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
      LEFT JOIN orchestration_v2_projection_provider_threads p ON p.thread_id = s.child_thread_id
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
    `.pipe(Effect.mapError(scanError("Subagent sessions could not be read."))),
    deps.sql<RunRow>`
      SELECT
        r.thread_id,
        r.status,
        r.requested_at,
        r.completed_at,
        r.provider,
        r.provider_instance_id,
        CASE
          WHEN json_valid(r.payload_json)
            THEN coalesce(
              json_extract(r.payload_json, '$.modelSelection.model'),
              json_extract(r.payload_json, '$.model')
            )
        END AS model
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
    `.pipe(Effect.mapError(scanError("Thread runs could not be read."))),
    deps.sql<ProviderTurnRow>`
      SELECT
        pt.thread_id,
        pt.status,
        pt.started_at,
        pt.completed_at
      FROM orchestration_v2_projection_provider_turns pt
      JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
    `.pipe(Effect.mapError(scanError("Provider turns could not be read."))),
  ]);

  const threadById = new Map(threads.map((t) => [t.thread_id, t]));
  const spansByNativeId = new Map<string, SessionSpan[]>();
  const addSpan = (span: SessionSpan) => {
    const existing = spansByNativeId.get(span.nativeId);
    if (existing) existing.push(span);
    else spansByNativeId.set(span.nativeId, [span]);
  };

  for (const row of providerThreads) {
    if (!row.native_id || !row.provider_instance_id) continue;
    const thread = threadById.get(row.thread_id);
    if (!thread) continue;
    addSpan({
      threadId: row.thread_id,
      instanceId: row.provider_instance_id as ProviderInstanceId,
      nativeId: row.native_id,
      startedMs: parseMs(thread.created_at) ?? 0,
      completedMs: null,
    });
  }

  for (const row of subagents) {
    if (!row.native_id || !row.provider_instance_id) continue;
    if (!threadById.has(row.thread_id)) continue;
    addSpan({
      threadId: row.thread_id,
      instanceId: row.provider_instance_id as ProviderInstanceId,
      nativeId: row.native_id,
      startedMs: parseMs(row.started_at ?? row.updated_at) ?? 0,
      completedMs: parseMs(row.completed_at),
    });
  }

  // Per-thread timing & completed run counts
  interface ThreadAccumulator {
    readonly row: ThreadRow;
    totalAgentTimeMs: number;
    todayAgentTimeMs: number;
    windowAgentTimeMs: number;
    runsByDay: Map<string, number>;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    apiCostUsd: number;
    sharesByKey: Map<
      string,
      {
        scopeTargetKey: string;
        driver: string;
        poolKey: string;
        label: string;
        percentOfPool: number;
        monthlyUsd: number | null;
      }
    >;
    modelsByKey: Map<
      string,
      {
        provider: string;
        instanceId: string | null;
        model: string;
        poolKey: string;
        inputTokens: number;
        cachedTokens: number;
        outputTokens: number;
        reasoningTokens: number;
        costUsd: number;
        runs: number;
        agentTimeMs: number;
      }
    >;
  }

  const threadAccById = new Map<string, ThreadAccumulator>();
  for (const row of threads) {
    threadAccById.set(row.thread_id, {
      row,
      totalAgentTimeMs: 0,
      todayAgentTimeMs: 0,
      windowAgentTimeMs: 0,
      runsByDay: new Map(days.map((d) => [d, 0])),
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      apiCostUsd: 0,
      sharesByKey: new Map(),
      modelsByKey: new Map(),
    });
  }

  const hasTurnsForThread = new Set<string>();
  for (const turn of turns) {
    const acc = threadAccById.get(turn.thread_id);
    if (!acc) continue;
    const startMs = parseMs(turn.started_at);
    if (startMs === null) continue;
    const endMs = parseMs(turn.completed_at) ?? (turn.status === "running" ? nowMs : null);
    if (endMs === null || endMs < startMs) continue;
    const duration = Math.max(0, Math.min(endMs, nowMs) - startMs);
    hasTurnsForThread.add(turn.thread_id);
    acc.totalAgentTimeMs += duration;
    if (endMs >= windowStartMs) acc.windowAgentTimeMs += duration;
    if (endMs >= todayStartMs) acc.todayAgentTimeMs += duration;
  }

  for (const run of runs) {
    const acc = threadAccById.get(run.thread_id);
    if (!acc) continue;
    const requestedMs = parseMs(run.requested_at);
    const completedMs = parseMs(run.completed_at);
    const duration =
      requestedMs !== null && completedMs !== null && completedMs >= requestedMs
        ? Math.max(0, Math.min(completedMs, nowMs) - requestedMs)
        : 0;
    if (!hasTurnsForThread.has(run.thread_id) && duration > 0) {
      acc.totalAgentTimeMs += duration;
      if (completedMs !== null && completedMs >= windowStartMs) acc.windowAgentTimeMs += duration;
      if (completedMs !== null && completedMs >= todayStartMs) acc.todayAgentTimeMs += duration;
    }
    if (run.status === "completed" && completedMs !== null && completedMs >= windowStartMs) {
      const key = dayKeyInZone(completedMs, resolvedZone);
      if (acc.runsByDay.has(key)) {
        acc.runsByDay.set(key, (acc.runsByDay.get(key) ?? 0) + 1);
      }
    }
    if (
      run.model &&
      run.model.trim().length > 0 &&
      completedMs !== null &&
      completedMs >= windowStartMs
    ) {
      const poolKey = safeModelPoolKey(run.provider, run.model);
      const key = `${run.provider}\0${run.provider_instance_id ?? ""}\0${run.model}\0${poolKey}`;
      const existing = acc.modelsByKey.get(key);
      if (existing) {
        existing.runs += 1;
        existing.agentTimeMs += duration;
      } else {
        acc.modelsByKey.set(key, {
          provider: run.provider,
          instanceId: run.provider_instance_id,
          model: run.model,
          poolKey,
          inputTokens: 0,
          cachedTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          costUsd: 0,
          runs: 1,
          agentTimeMs: duration,
        });
      }
    }
  }

  // Fetch provider state, settings, quota history, and token attribution in parallel where independent
  const [providers, limitSources, settings, historyResult] = yield* Effect.all([
    deps.providerRegistry.getProviders,
    deps.usageLimitSources.current,
    deps.serverSettings.getSettings.pipe(
      Effect.mapError(scanError("Server settings could not be read.")),
    ),
    deps.usageQuotaHistory
      .getHistory({
        sinceTime: isoFromMs(historySinceMs),
        includeSnapshots: true,
      })
      .pipe(
        Effect.catch((err) => {
          partialReasons.push(err.detail || "Quota history unavailable.");
          return Effect.succeed({
            trackingSince: null,
            capacityStatus: "unavailable" as const,
            generatedAt: isoFromMs(nowMs),
            scopes: [],
            cycles: [],
            snapshots: [],
          });
        }),
      ),
  ]);

  const providersById = new Map(providers.map((p) => [p.instanceId, p]));
  const targets = collectLiveWindowTargets(providers, limitSources, settings, {});

  // Keep distinct (scopeTargetKey, poolKey) pairs so Antigravity gemini & 3p never collapse.
  const poolsByKey = new Map<string, PoolSpec>();
  for (const target of targets) {
    const { window } = target;
    const owner = resolveTargetOwner({
      scopeTargetKey: target.scopeTargetKey,
      driver: target.driver,
      providersById,
      limitSources,
      settings,
      liveIdentityOverride: target.identity,
    });
    if (!owner.usageProvider || owner.ownerAmbiguous) continue;
    const poolKey = classifyQuotaPoolKey(target.driver, window.label || window.id);
    const windowKind = buildSubscriptionWindowKind(window.kind, window.windowDurationMins);
    const dedupeKey = `${target.scopeTargetKey}\0${poolKey}`;
    const existing = poolsByKey.get(dedupeKey);
    if (existing && poolWindowRank(existing.windowKind) > poolWindowRank(windowKind)) {
      continue;
    }

    const scope = historyResult.scopes.find(
      (s) => s.scopeTargetKey === target.scopeTargetKey && s.driver === target.driver,
    );
    const conflict =
      scope !== undefined &&
      owner.liveIdentity !== null &&
      identitiesConflict(scope.identityFingerprint, owner.liveIdentity);
    const series =
      scope && !conflict
        ? historyResult.snapshots
            .filter(
              (s) =>
                s.scopeTargetKey === scope.scopeTargetKey &&
                s.accountScopeKey === scope.epochId &&
                s.driver === scope.driver &&
                s.windowId === window.id &&
                classifyQuotaPoolKey(s.driver, s.windowLabel || s.windowId) === poolKey,
            )
            .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt))
        : [];
    const usedPercent =
      typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)
        ? Math.max(0, Math.min(100, window.usedPercent))
        : null;
    const remainingPercent = usedPercent !== null ? Math.max(0, 100 - usedPercent) : null;
    const monthlyUsd =
      resolveSubscriptionMonthlyPriceUsd({ provider: owner.usageProvider, plan: owner.plan })
        ?.monthlyUsd ?? null;
    const ageMs = target.checkedAtMs > 0 ? nowMs - target.checkedAtMs : Number.POSITIVE_INFINITY;

    poolsByKey.set(dedupeKey, {
      scopeTargetKey: target.scopeTargetKey,
      driver: target.driver,
      usageProvider: owner.usageProvider,
      instanceIds: owner.attributedInstanceIds,
      poolKey,
      label: poolDisplayLabel(target.driver, poolKey, window.label),
      windowId: window.id,
      windowKind,
      usedPercent,
      remainingPercent,
      resetsAt: window.resetsAt ?? null,
      windowDurationMins: window.windowDurationMins ?? null,
      monthlyUsd,
      snapshots: series,
      partial: conflict || series.length < 2 || owner.tokenRecordsMissing,
      stale: ageMs > 15 * 60_000,
    });
  }

  const pools = [...poolsByKey.values()];

  const attribution = yield* deps.usage
    .queryTokenAttribution({
      minWindowStartMs: historySinceMs,
      maxWindowEndMs: nowMs + 1,
      maxStaleMs: 120_000,
      awaitRefresh: false,
      instanceOwnedOnly: false,
    })
    .pipe(
      Effect.catch((err) => {
        partialReasons.push(err.detail || "Token attribution unavailable.");
        return Effect.succeed({
          records: [] as ReadonlyArray<UsageAttributedRecord>,
          sources: [],
          dirsByInstanceId: new Map<ProviderInstanceId, ReadonlyArray<string>>(),
        });
      }),
    );

  if (attribution.sources.some((s) => s.status === "partial" || s.status === "failed")) {
    partialReasons.push("One or more transcript usage sources are partial or unavailable.");
  }

  // Group 6h burn accumulator keyed by `${groupId ?? "__ungrouped__"}\0${scopeTargetKey}\0${poolKey}`
  const groupBurnMap = new Map<
    string,
    {
      groupKey: string;
      scopeTargetKey: string;
      poolKey: string;
      label: string;
      buckets: Array<{ bucketStart: string; percentBurned: number; apiCostUsd: number }>;
    }
  >();
  const ensureGroupBurn = (groupId: string | null, pool: PoolSpec) => {
    const groupKey = groupId ?? "__ungrouped__";
    const mapKey = `${groupKey}\0${pool.scopeTargetKey}\0${pool.poolKey}`;
    let entry = groupBurnMap.get(mapKey);
    if (!entry) {
      entry = {
        groupKey,
        scopeTargetKey: pool.scopeTargetKey,
        poolKey: pool.poolKey,
        label: pool.label,
        buckets: emptyBurnBuckets(hourStarts),
      };
      groupBurnMap.set(mapKey, entry);
    }
    return entry;
  };

  // Attribute tokens & API cost to matching active threads (within windowDays)
  const recordByPoolKey = new Map<string, UsageAttributedRecord[]>();
  for (const record of attribution.records) {
    if (record.timestampMs > nowMs) continue;
    const poolKey = safeModelPoolKey(record.provider, record.model);
    const poolBucketKey = `${record.provider}\0${poolKey}`;
    const existingList = recordByPoolKey.get(poolBucketKey);
    if (existingList) existingList.push(record);
    else recordByPoolKey.set(poolBucketKey, [record]);

    if (record.timestampMs < lookbackStartMs) continue;
    if (!record.sessionId) continue;
    const spans = spansByNativeId.get(record.sessionId);
    if (!spans) continue;
    const matchedThreadIds = isThreadRecordMatch(record, spans);
    if (matchedThreadIds.length === 0) continue;

    const recordCost =
      !record.costUnknown &&
      typeof record.costUsd === "number" &&
      Number.isFinite(record.costUsd) &&
      record.costUsd >= 0
        ? record.costUsd
        : 0;
    const recordTokens =
      !record.tokensUnknown &&
      typeof record.tokens === "number" &&
      Number.isFinite(record.tokens) &&
      record.tokens >= 0
        ? record.tokens
        : 0;
    const splitCost = recordCost / matchedThreadIds.length;
    const splitTokens = recordTokens / matchedThreadIds.length;

    for (const threadId of matchedThreadIds) {
      const acc = threadAccById.get(threadId);
      if (!acc) continue;
      if (record.timestampMs >= windowStartMs) {
        acc.inputTokens += Math.round(splitTokens);
        acc.apiCostUsd += splitCost;
        const modelKey = `${record.provider}\0${record.instanceIds[0] ?? ""}\0${record.model}\0${poolKey}`;
        const existingModel = acc.modelsByKey.get(modelKey);
        if (existingModel) {
          existingModel.inputTokens += Math.round(splitTokens);
          existingModel.costUsd += splitCost;
        } else {
          acc.modelsByKey.set(modelKey, {
            provider: record.provider,
            instanceId: record.instanceIds[0] ?? null,
            model: record.model,
            poolKey,
            inputTokens: Math.round(splitTokens),
            cachedTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            costUsd: splitCost,
            runs: 0,
            agentTimeMs: 0,
          });
        }
      }
      const hourIdx = hourBucketIndex(record.timestampMs, hourStarts);
      if (hourIdx >= 0 && splitCost > 0) {
        const groupKey = acc.row.group_id ?? "__ungrouped__";
        const mapKey = `${groupKey}\0api:${record.provider}\0${poolKey}`;
        let entry = groupBurnMap.get(mapKey);
        if (!entry) {
          entry = {
            groupKey,
            scopeTargetKey: `api:${record.provider}`,
            poolKey,
            label: poolDisplayLabel(record.provider, poolKey),
            buckets: emptyBurnBuckets(hourStarts),
          };
          groupBurnMap.set(mapKey, entry);
        }
        entry.buckets[hourIdx]!.apiCostUsd += splitCost;
      }
    }
  }

  // Attribute snapshot delta points across pools and groups
  const identityByInstanceId = new Map(providers.map((p) => [p.instanceId, providerIdentity(p)]));
  const poolPaces: QuotaPoolPace[] = [];

  for (const pool of pools) {
    const poolBurn6h = emptyBurnBuckets(hourStarts);
    const conflict = hasSharedDirConflict({
      attributedIds: pool.instanceIds,
      dirsByInstanceId: attribution.dirsByInstanceId,
      identityByInstanceId,
    });
    const sourceMissing = sourcesMissingForRange(
      pool.instanceIds,
      attribution.sources,
      historySinceMs,
      nowMs + 1,
    );
    const poolPartial = pool.partial || conflict || sourceMissing;
    if (conflict) {
      partialReasons.push(`Shared transcript directory conflict for ${pool.label}.`);
    }

    const ownedRecords = (recordByPoolKey.get(`${pool.usageProvider}\0${pool.poolKey}`) ?? [])
      .filter((r) => r.instanceIds.some((id) => pool.instanceIds.includes(id)))
      .sort((a, b) => a.timestampMs - b.timestampMs);

    let cursor = 0;
    let baseline: PoolSpec["snapshots"][number] | undefined;
    for (const sample of pool.snapshots) {
      const endMs = parseMs(sample.observedAt);
      if (endMs === null || endMs > nowMs) continue;
      if (
        baseline &&
        sample.cycleId === baseline.cycleId &&
        sample.usedPercent === baseline.usedPercent
      ) {
        continue;
      }
      const delta =
        baseline &&
        sample.cycleId === baseline.cycleId &&
        endMs > (parseMs(baseline.observedAt) ?? 0)
          ? Math.max(0, sample.usedPercent - baseline.usedPercent)
          : 0;
      baseline = sample;

      const hourIdx = hourBucketIndex(endMs, hourStarts);
      if (hourIdx >= 0 && delta > 0) {
        poolBurn6h[hourIdx]!.percentBurned += delta;
      }

      const first = cursor;
      let totalTokens = 0;
      let totalCost = 0;
      let priced = true;
      while (cursor < ownedRecords.length && ownedRecords[cursor]!.timestampMs <= endMs) {
        const rec = ownedRecords[cursor++]!;
        totalTokens += finiteNonNegative(rec.tokens);
        if (
          rec.costUnknown ||
          rec.costUsd === undefined ||
          !Number.isFinite(rec.costUsd) ||
          rec.costUsd < 0
        ) {
          priced = false;
        } else {
          totalCost += rec.costUsd;
        }
      }
      const weight = priced ? totalCost : totalTokens;
      if (conflict || delta <= 0 || weight <= 0) continue;

      for (let i = first; i < cursor; i += 1) {
        const rec = ownedRecords[i]!;
        if (!rec.sessionId) continue;
        const spans = spansByNativeId.get(rec.sessionId);
        if (!spans) continue;
        const matchedThreads = isThreadRecordMatch(rec, spans);
        if (matchedThreads.length === 0) continue;
        const rawWeight = priced ? finiteNonNegative(rec.costUsd) : finiteNonNegative(rec.tokens);
        const points = (delta * rawWeight) / weight;
        const perThread = points / matchedThreads.length;
        const recHourIdx = hourBucketIndex(rec.timestampMs, hourStarts);

        for (const threadId of matchedThreads) {
          const acc = threadAccById.get(threadId);
          if (!acc) continue;
          if (rec.timestampMs >= windowStartMs) {
            const shareKey = `${pool.scopeTargetKey}\0${pool.poolKey}`;
            const existing = acc.sharesByKey.get(shareKey);
            if (existing) {
              existing.percentOfPool += perThread;
            } else {
              acc.sharesByKey.set(shareKey, {
                scopeTargetKey: pool.scopeTargetKey,
                driver: pool.driver,
                poolKey: pool.poolKey,
                label: pool.label,
                percentOfPool: perThread,
                monthlyUsd: pool.monthlyUsd,
              });
            }
          }
          if (recHourIdx >= 0 && perThread > 0) {
            const burnEntry = ensureGroupBurn(acc.row.group_id, pool);
            burnEntry.buckets[recHourIdx]!.percentBurned += perThread;
          }
        }
      }
    }

    const pace = computePoolPace({
      remainingPercent: pool.remainingPercent,
      resetsAt: pool.resetsAt,
      nowMs,
      hourlyBurn6h: poolBurn6h,
    });

    poolPaces.push({
      scopeTargetKey: pool.scopeTargetKey,
      driver: pool.driver,
      instanceIds: [...pool.instanceIds],
      poolKey: pool.poolKey,
      label: pool.label,
      usedPercent: pool.usedPercent,
      remainingPercent: pool.remainingPercent,
      resetsAt: pool.resetsAt,
      windowDurationMins: pool.windowDurationMins,
      monthlyUsd: pool.monthlyUsd,
      hourlyBurn6h: poolBurn6h as ReadonlyArray<HourlyBurnBucket>,
      budgetPerHour: pace.budgetPerHour,
      paceMultiplier: pace.paceMultiplier,
      hoursUntilEmpty: pace.hoursUntilEmpty,
      hoursUntilReset: pace.hoursUntilReset,
      ...(pool.stale || poolPartial ? { stale: pool.stale } : {}),
    });
  }

  const paceByPoolKey = new Map(poolPaces.map((p) => [`${p.scopeTargetKey}\0${p.poolKey}`, p]));

  // Assemble groups + ungrouped bucket
  interface GroupBucket {
    readonly groupId: string | null;
    readonly label: string;
    readonly threads: GroupThreadMetric[];
    totalAgentTimeMs: number;
    todayAgentTimeMs: number;
    windowAgentTimeMs: number;
    runsByDay: Map<string, number>;
    tokensList: GroupTokenTotals[];
    apiCostUsd: number;
    sharesByKey: Map<
      string,
      {
        scopeTargetKey: string;
        driver: string;
        poolKey: string;
        label: string;
        percentOfPool: number;
        monthlyUsd: number | null;
      }
    >;
    modelsByKey: Map<
      string,
      GroupModelMetric & {
        costUsd: number;
        runs: number;
        agentTimeMs: number;
        inputTokens: number;
        cachedTokens: number;
        outputTokens: number;
        reasoningTokens: number;
      }
    >;
  }

  const groupsByKey = new Map<string, GroupBucket>();
  for (const acc of threadAccById.values()) {
    const groupId = acc.row.group_id;
    const groupKey = groupId ?? "__ungrouped__";
    let group = groupsByKey.get(groupKey);
    if (!group) {
      group = {
        groupId,
        label: groupId === null ? "Ungrouped" : acc.row.group_name?.trim() || groupId,
        threads: [],
        totalAgentTimeMs: 0,
        todayAgentTimeMs: 0,
        windowAgentTimeMs: 0,
        runsByDay: new Map(days.map((d) => [d, 0])),
        tokensList: [],
        apiCostUsd: 0,
        sharesByKey: new Map(),
        modelsByKey: new Map(),
      };
      groupsByKey.set(groupKey, group);
    }

    const threadTokens: GroupTokenTotals = {
      input: acc.inputTokens,
      cached: acc.cachedTokens,
      output: acc.outputTokens,
      reasoning: acc.reasoningTokens,
    };
    const threadShares: GroupSubscriptionShare[] = [...acc.sharesByKey.values()].map((s) => ({
      scopeTargetKey: s.scopeTargetKey,
      driver: s.driver,
      poolKey: s.poolKey,
      label: s.label,
      percentOfPool: s.percentOfPool,
      estimatedUsd: estimateShareUsd(s.percentOfPool, s.monthlyUsd),
    }));
    const threadRuns: DailyRunCount[] = days.map((day) => ({
      day,
      count: acc.runsByDay.get(day) ?? 0,
    }));
    const threadModels: GroupModelMetric[] = [...acc.modelsByKey.values()].sort(
      (a, b) => b.costUsd - a.costUsd || b.inputTokens - a.inputTokens || b.runs - a.runs,
    );

    group.threads.push({
      threadId: acc.row.thread_id,
      projectId: acc.row.project_id,
      title: acc.row.title,
      status: acc.row.status ?? "idle",
      snoozedUntil: acc.row.snoozed_until,
      totalAgentTimeMs: acc.totalAgentTimeMs,
      todayAgentTimeMs: acc.todayAgentTimeMs,
      windowAgentTimeMs: acc.windowAgentTimeMs,
      completedRunsByDay: threadRuns,
      tokens: threadTokens,
      apiCostUsd: acc.apiCostUsd,
      subscriptionShares: threadShares,
      models: threadModels,
    });

    group.totalAgentTimeMs += acc.totalAgentTimeMs;
    group.todayAgentTimeMs += acc.todayAgentTimeMs;
    group.windowAgentTimeMs += acc.windowAgentTimeMs;
    for (const day of days) {
      group.runsByDay.set(day, (group.runsByDay.get(day) ?? 0) + (acc.runsByDay.get(day) ?? 0));
    }
    group.tokensList.push(threadTokens);
    group.apiCostUsd += acc.apiCostUsd;

    for (const [k, s] of acc.sharesByKey) {
      const existing = group.sharesByKey.get(k);
      if (existing) existing.percentOfPool += s.percentOfPool;
      else group.sharesByKey.set(k, { ...s });
    }
    for (const [k, m] of acc.modelsByKey) {
      const existing = group.modelsByKey.get(k);
      if (existing) {
        existing.inputTokens += m.inputTokens;
        existing.cachedTokens += m.cachedTokens;
        existing.outputTokens += m.outputTokens;
        existing.reasoningTokens += m.reasoningTokens;
        existing.costUsd += m.costUsd;
        existing.runs += m.runs;
        existing.agentTimeMs += m.agentTimeMs;
      } else {
        group.modelsByKey.set(k, { ...m });
      }
    }
  }

  const groups: GroupUsageMetric[] = [...groupsByKey.entries()]
    .map(([groupKey, group]) => {
      const hourlyBurn6h: GroupHourlyBurn[] = [];
      for (const entry of groupBurnMap.values()) {
        if (entry.groupKey !== groupKey) continue;
        const lastHourPercent = entry.buckets[entry.buckets.length - 1]?.percentBurned ?? 0;
        const sum = entry.buckets.reduce((acc, b) => acc + b.percentBurned, 0);
        const avg6hPercent = sum / BURN_HOURS;
        const poolPace = paceByPoolKey.get(`${entry.scopeTargetKey}\0${entry.poolKey}`);
        const paceMultiplier =
          poolPace?.budgetPerHour && poolPace.budgetPerHour > 0
            ? avg6hPercent / poolPace.budgetPerHour
            : null;
        hourlyBurn6h.push({
          scopeTargetKey: entry.scopeTargetKey,
          poolKey: entry.poolKey,
          label: entry.label,
          buckets: entry.buckets,
          lastHourPercent,
          avg6hPercent,
          paceMultiplier,
        });
      }

      const sortedThreads = [...group.threads].sort(
        (a, b) =>
          b.apiCostUsd - a.apiCostUsd ||
          b.tokens.input - a.tokens.input ||
          b.windowAgentTimeMs - a.windowAgentTimeMs,
      );

      return {
        groupId: group.groupId,
        label: group.label,
        threadCount: group.threads.length,
        totalAgentTimeMs: group.totalAgentTimeMs,
        todayAgentTimeMs: group.todayAgentTimeMs,
        windowAgentTimeMs: group.windowAgentTimeMs,
        completedRunsByDay: days.map((day) => ({
          day,
          count: group.runsByDay.get(day) ?? 0,
        })),
        tokens: sumTokens(group.tokensList),
        apiCostUsd: group.apiCostUsd,
        subscriptionShares: [...group.sharesByKey.values()].map((s) => ({
          scopeTargetKey: s.scopeTargetKey,
          driver: s.driver,
          poolKey: s.poolKey,
          label: s.label,
          percentOfPool: s.percentOfPool,
          estimatedUsd: estimateShareUsd(s.percentOfPool, s.monthlyUsd),
        })),
        models: [...group.modelsByKey.values()].sort(
          (a, b) => b.costUsd - a.costUsd || b.inputTokens - a.inputTokens || b.runs - a.runs,
        ),
        hourlyBurn6h,
        threads: sortedThreads,
      };
    })
    .sort((a, b) => {
      if (a.groupId === null && b.groupId !== null) return 1;
      if (a.groupId !== null && b.groupId === null) return -1;
      return (
        b.apiCostUsd - a.apiCostUsd ||
        b.windowAgentTimeMs - a.windowAgentTimeMs ||
        a.label.localeCompare(b.label)
      );
    });

  // Preserve unused-variable check clarity for todayKey while validating day map alignment
  void todayKey;

  return {
    generatedAt: isoFromMs(nowMs),
    windowDays,
    timeZone,
    partial: partialReasons.length > 0,
    partialReasons: [...new Set(partialReasons)],
    pools: poolPaces,
    groups,
  };
});
