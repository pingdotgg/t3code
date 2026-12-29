import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  UsageReadError,
  type UsageQuotaCycle,
  type UsageQuotaCycleCompleteness,
  type UsageQuotaPeriod,
  type UsageQuotaHistory,
  type UsageQuotaHistoryInput,
  type UsageQuotaHistoryScope,
  type UsageQuotaSnapshotPoint,
  type UsageQuotaSourceKind,
} from "@t3tools/contracts/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../serverSettings.ts";
import {
  hasEnabledAllowedManagedCodex,
  providerScopeTargetKey,
  purgeQuotaHistoryRows,
  usageLimitSourceScopeTargetKey,
} from "./usageCachePurge.ts";

const RESET_JITTER_MS = 5 * 60_000;
const RESET_PERCENT_DROP_THRESHOLD = 10;
const MID_CYCLE_REFILL_DROP_THRESHOLD = 25;
const AT_RESET_THRESHOLD_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
const DEFAULT_RETENTION_DAYS = 92;

export interface IdentityFields {
  readonly email: string | null;
  readonly workspaceId: string | null;
  readonly credentialFingerprint: string | null;
}

interface EpochRow {
  readonly scope_target_key: string;
  readonly epoch_id: string;
  readonly identity_fingerprint: string | null;
  readonly last_auth_status: string | null;
  readonly updated_at: string;
}

interface CycleRow {
  readonly id: number;
  readonly source_kind: UsageQuotaSourceKind;
  readonly scope_target_key: string;
  readonly account_scope_key: string;
  readonly driver: string;
  readonly window_id: string;
  readonly window_kind: ServerProviderUsageWindow["kind"];
  readonly window_label: string;
  readonly resets_at: string | null;
  readonly window_duration_mins: number | null;
  readonly started_at: string;
  readonly closed_at: string | null;
  readonly peak_used_percent: number;
  readonly last_used_percent: number;
  readonly last_observed_at: string;
  readonly sample_count: number;
  readonly completeness: UsageQuotaCycleCompleteness;
}

interface SnapshotRow {
  readonly id: number;
  readonly environment_id: string | null;
  readonly source_kind: UsageQuotaSourceKind;
  readonly scope_target_key: string;
  readonly account_scope_key: string;
  readonly driver: string;
  readonly window_id: string;
  readonly window_kind: ServerProviderUsageWindow["kind"];
  readonly window_label: string;
  readonly used_percent: number;
  readonly resets_at: string | null;
  readonly window_duration_mins: number | null;
  readonly observed_at: string;
  readonly cycle_id: number;
}

interface ObservedInterval {
  readonly start: number;
  end: number;
}

// Internal coverage for token attribution; only aggregate periods go on the wire.
type HistoryWithIntervals = UsageQuotaHistory & {
  readonly comparisonIntervals?: ReadonlyMap<UsageQuotaPeriod, readonly ObservedInterval[]>;
  /** Earliest clean 0%-anchored reset timestamp (ms) observed inside an open cycle's current epoch. */
  readonly openCycleResetAnchors?: ReadonlyMap<
    string,
    { readonly startMs: number; readonly refilled: boolean }
  >;
};

const WEEK_MS = 7 * DAY_MS;

function comparisonChanges(
  nowMs: number,
  timeZone: string,
  cycles: readonly UsageQuotaCycle[],
  epochs: ReadonlyMap<string, EpochRow>,
  snapshots: readonly SnapshotRow[],
) {
  const zone = Option.getOrElse(DateTime.zoneMakeNamed(timeZone), () => DateTime.zoneMakeOffset(0));
  const now = DateTime.setZone(DateTime.makeUnsafe(nowMs), zone);
  const days = Array.from({ length: 7 }, (_, i) =>
    DateTime.toEpochMillis(DateTime.startOf(DateTime.subtract(now, { days: 6 - i }), "day")),
  );
  const rolling = (hours: number) =>
    Array.from({ length: 7 }, (_, i) => nowMs - (7 - i) * hours * 3_600_000);
  const five = rolling(5);
  const twelve = rolling(12);
  const comparisonIntervals = new Map<UsageQuotaPeriod, ObservedInterval[]>();

  function meter(cycle: UsageQuotaCycle) {
    const { scopeTargetKey, accountScopeKey, driver, windowId } = cycle;
    const reset = parseIsoMs(cycle.resetsAt);
    const anchored =
      cycle.windowKind === "weekly" && reset !== null && reset > nowMs && reset <= nowMs + WEEK_MS;
    const weekStart = anchored ? reset - WEEK_MS : nowMs - WEEK_MS;
    const group = (period: UsageQuotaPeriod["period"], starts: number[], open = false) => ({
      cursor: 0,
      buckets: starts.map((start, i) => ({
        period,
        start,
        end: starts[i + 1] ?? nowMs,
        partial: open && i === starts.length - 1,
        usedPercent: 0,
        spans: [] as ObservedInterval[],
      })),
    });
    const groups = [
      group("5h", five),
      group("12h", twelve),
      group("daily", days, true),
      group("weekly", [weekStart - WEEK_MS, weekStart], anchored),
    ];

    let prev: SnapshotRow | undefined;
    let start = 0;
    const add = (row: SnapshotRow) => {
      if (
        row.driver !== driver ||
        row.scope_target_key !== scopeTargetKey ||
        row.account_scope_key !== accountScopeKey ||
        row.window_id !== windowId ||
        row.source_kind !== cycle.sourceKind ||
        row.window_kind !== cycle.windowKind ||
        (row.resets_at !== null && row.observed_at > row.resets_at)
      ) {
        prev = undefined;
        return;
      }
      const end = Date.parse(row.observed_at);
      if (
        prev &&
        prev.cycle_id === row.cycle_id &&
        (prev.resets_at === null ||
          (row.observed_at <= prev.resets_at &&
            (prev.used_percent === 0 ||
              row.resets_at === null ||
              Math.abs(Date.parse(prev.resets_at) - Date.parse(row.resets_at)) <= RESET_JITTER_MS)))
      ) {
        const delta = row.used_percent - prev.used_percent;
        for (const series of groups) {
          while (end > series.buckets[series.cursor]!.end) series.cursor++;
          const bucket = series.buckets[series.cursor]!;
          // A pair straddling a boundary cannot be split without extrapolating.
          if (start < bucket.start) continue;
          if (delta < 0 || start === end) {
            bucket.partial = true;
            continue;
          }
          bucket.usedPercent += delta;
          const last = bucket.spans.at(-1);
          if (last?.end === start) last.end = end;
          else bucket.spans.push({ start, end });
        }
        // Small negative jitters hold the high-water mark; a major refill/reset drop resets the baseline
        // so subsequent consumption in the same cycle is still attributed honestly.
        if (delta < 0) {
          if (-delta >= RESET_PERCENT_DROP_THRESHOLD) {
            prev = row;
            start = end;
          }
          return;
        }
      }
      prev = row;
      start = end;
    };
    const finish = () => {
      for (const { buckets } of groups) {
        for (const { period, start, end, usedPercent, partial, spans } of buckets) {
          comparisonIntervals.set(
            {
              scopeTargetKey,
              accountScopeKey,
              driver,
              windowId,
              period,
              startedAt: formatIsoMs(start),
              endedAt: formatIsoMs(end),
              usedPercent: spans.length ? usedPercent : null,
              partial:
                partial || spans.length !== 1 || spans[0]!.start !== start || spans[0]!.end !== end,
            },
            spans,
          );
        }
      }
    };
    return { add, finish };
  }

  const active = new Map<string, ReturnType<typeof meter>>();
  const key = (c: UsageQuotaCycle) =>
    JSON.stringify([
      c.sourceKind,
      c.scopeTargetKey,
      c.accountScopeKey,
      c.driver,
      c.windowId,
      c.windowKind,
    ]);
  for (const cycle of cycles) {
    if (
      cycle.closedAt === null &&
      epochs.get(cycle.scopeTargetKey)?.epoch_id === cycle.accountScopeKey
    ) {
      active.set(key(cycle), meter(cycle));
    }
  }
  const byCycle = new Map<number, ReturnType<typeof meter>>();
  for (const cycle of cycles) {
    const series = active.get(key(cycle));
    if (series) byCycle.set(cycle.id, series);
  }
  const since = formatIsoMs(nowMs - 2 * WEEK_MS);
  const until = formatIsoMs(nowMs);
  for (const row of snapshots) {
    if (row.observed_at >= since && row.observed_at <= until) byCycle.get(row.cycle_id)?.add(row);
  }
  for (const series of active.values()) series.finish();
  return { comparisonUsage: [...comparisonIntervals.keys()], comparisonIntervals };
}

const decodeIdentityFields = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      email: Schema.NullOr(Schema.String),
      workspaceId: Schema.NullOr(Schema.String),
      credentialFingerprint: Schema.NullOr(Schema.String),
    }),
  ),
);

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function formatIsoMs(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function normalizeIso(value: string | null | undefined): string | null {
  const ms = parseIsoMs(value);
  return ms === null ? null : formatIsoMs(ms);
}

export function normalizeIdentityFields(input: {
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly credentialFingerprint?: string | undefined;
}): IdentityFields {
  return {
    email: input.email?.trim().toLowerCase() || null,
    workspaceId: input.workspaceId?.trim() || null,
    credentialFingerprint: input.credentialFingerprint?.trim() || null,
  };
}

export function serializeIdentityFields(fields: IdentityFields): string | null {
  if (
    fields.email === null &&
    fields.workspaceId === null &&
    fields.credentialFingerprint === null
  ) {
    return null;
  }
  return JSON.stringify(fields);
}

export function identitiesConflict(previousJson: string | null, next: IdentityFields): boolean {
  if (previousJson === null) return false;
  const parsed = decodeIdentityFields(previousJson);
  if (Option.isNone(parsed)) return false;
  const prev = parsed.value;
  return (
    (prev.email !== null && next.email !== null && prev.email !== next.email) ||
    (prev.workspaceId !== null &&
      next.workspaceId !== null &&
      prev.workspaceId !== next.workspaceId) ||
    (prev.credentialFingerprint !== null &&
      next.credentialFingerprint !== null &&
      prev.credentialFingerprint !== next.credentialFingerprint)
  );
}

function mergeIdentityFields(previousJson: string | null, next: IdentityFields): string | null {
  if (previousJson === null) return serializeIdentityFields(next);
  const parsed = decodeIdentityFields(previousJson);
  if (Option.isNone(parsed)) return serializeIdentityFields(next);
  const prev = parsed.value;
  return serializeIdentityFields({
    email: next.email ?? prev.email,
    workspaceId: next.workspaceId ?? prev.workspaceId,
    credentialFingerprint: next.credentialFingerprint ?? prev.credentialFingerprint,
  });
}

function formatCompactPercent(usedPercent: number): string {
  const clamped = Math.max(0, Math.min(100, usedPercent));
  if (Number.isInteger(clamped)) return String(clamped);
  return clamped.toFixed(1).replace(/\.0$/, "");
}

function formatRelativeAge(ageMs: number): string {
  const safeMs = Math.max(0, ageMs);
  if (safeMs < 60_000) return "just now";
  const mins = Math.floor(safeMs / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function isPhantomRollingZeroCycle(row: CycleRow): boolean {
  if (row.closed_at === null) return false;
  if (row.peak_used_percent > 0 || row.last_used_percent > 0) return false;
  if (row.scope_target_key.startsWith("omp:") && row.sample_count <= 1) return true;
  const closedMs = parseIsoMs(row.closed_at);
  const resetMs = parseIsoMs(row.resets_at);
  if (closedMs === null || resetMs === null) return false;
  return closedMs < resetMs - AT_RESET_THRESHOLD_MS;
}

function formatQuotaObservation(
  lastUsedPercent: number,
  lastObservedAtIso: string,
  resetsAtIso: string | null,
  nowMs: number,
): {
  readonly msBeforeReset: number | null;
  readonly observationBadgeKind: "atReset" | "lastObserved";
  readonly observationLabel: string;
} {
  const observedMs = Date.parse(lastObservedAtIso);
  const resetMs = parseIsoMs(resetsAtIso);
  const msBeforeReset = resetMs !== null && !Number.isNaN(observedMs) ? resetMs - observedMs : null;
  const isAtReset =
    msBeforeReset !== null && msBeforeReset >= 0 && msBeforeReset <= AT_RESET_THRESHOLD_MS;
  return {
    msBeforeReset,
    observationBadgeKind: isAtReset ? "atReset" : "lastObserved",
    observationLabel: isAtReset
      ? "At reset"
      : `Last observed: ${formatCompactPercent(lastUsedPercent)}% (${formatRelativeAge(nowMs - observedMs)})`,
  };
}

export interface RecordWindowSampleInput {
  readonly environmentId?: string | null;
  readonly sourceKind: UsageQuotaSourceKind;
  readonly scopeTargetKey: string;
  readonly driver: ProviderDriverKind;
  readonly window: ServerProviderUsageWindow;
  readonly observedAt: string;
  readonly identity?: {
    readonly email?: string | undefined;
    readonly workspaceId?: string | undefined;
    readonly credentialFingerprint?: string | undefined;
  };
  readonly authStatus?: string | undefined;
  readonly probeFailed?: boolean | undefined;
}

export interface AuthTransitionInput {
  readonly scopeTargetKey: string;
  readonly event: "onSignedIn" | "onSignedOut" | "onAuthRequired";
  readonly identity?: {
    readonly email?: string | undefined;
    readonly workspaceId?: string | undefined;
    readonly credentialFingerprint?: string | undefined;
  };
  readonly occurredAt?: string;
}

export class UsageQuotaHistoryService extends Context.Service<
  UsageQuotaHistoryService,
  {
    readonly recordProviderSnapshot: (
      provider: ServerProvider,
      options?: { readonly nowMs?: number; readonly environmentId?: string | null },
    ) => Effect.Effect<void>;
    readonly recordLimitSourceSnapshot: (
      source: UsageLimitSourceSnapshot,
      options?: { readonly nowMs?: number; readonly environmentId?: string | null },
    ) => Effect.Effect<void>;
    readonly recordWindowSample: (input: RecordWindowSampleInput) => Effect.Effect<void>;
    readonly recordAuthTransition: (input: AuthTransitionInput) => Effect.Effect<void>;
    readonly pruneExpired: (nowMs?: number) => Effect.Effect<number>;
    readonly purgeScope: (scopeTargetKey: string) => Effect.Effect<void>;
    readonly getHistory: (
      input?: UsageQuotaHistoryInput,
    ) => Effect.Effect<HistoryWithIntervals, UsageReadError>;
  }
>()("t3/usage/UsageQuotaHistoryService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const writeLock = yield* Semaphore.make(1);

  const generateEpochId = random.uuidV4();

  const closeOpenCyclesForScope = Effect.fnUntraced(function* (
    scopeTargetKey: string,
    closedAt: string,
    reason?: "authRotation",
  ) {
    const openCycles = yield* sql<CycleRow>`
      SELECT *
      FROM usage_quota_cycles
      WHERE scope_target_key = ${scopeTargetKey} AND closed_at IS NULL
    `;
    const closedAtMs = Date.parse(closedAt);
    for (const cycle of openCycles) {
      const resetMs = parseIsoMs(cycle.resets_at);
      const lastObservedMs = Date.parse(cycle.last_observed_at);
      const effectiveClosedAt =
        resetMs !== null && closedAtMs >= resetMs ? cycle.resets_at! : closedAt;
      const missedResetEnd =
        reason === "authRotation" ||
        (resetMs !== null && resetMs - lastObservedMs > AT_RESET_THRESHOLD_MS);
      const nextCompleteness: UsageQuotaCycleCompleteness =
        cycle.completeness === "partial" || missedResetEnd ? "partial" : "complete";
      yield* sql`
        UPDATE usage_quota_cycles
        SET closed_at = ${effectiveClosedAt}, completeness = ${nextCompleteness}
        WHERE id = ${cycle.id}
      `;
    }
  });

  const resolveOrRotateEpoch = Effect.fnUntraced(function* (input: {
    readonly scopeTargetKey: string;
    readonly identity: IdentityFields;
    readonly authStatus: string | null;
    readonly timestampIso: string;
  }) {
    const existingRows = yield* sql<EpochRow>`
      SELECT scope_target_key, epoch_id, identity_fingerprint, last_auth_status, updated_at
      FROM usage_account_epochs
      WHERE scope_target_key = ${input.scopeTargetKey}
      LIMIT 1
    `;
    const existing = existingRows[0];
    if (existing === undefined) {
      const epochId = yield* generateEpochId;
      const fingerprint = serializeIdentityFields(input.identity);
      yield* sql`
        INSERT INTO usage_account_epochs (
          scope_target_key,
          epoch_id,
          identity_fingerprint,
          last_auth_status,
          updated_at
        )
        VALUES (
          ${input.scopeTargetKey},
          ${epochId},
          ${fingerprint},
          ${input.authStatus},
          ${input.timestampIso}
        )
      `;
      return epochId;
    }

    const authSignedOut =
      existing.last_auth_status === "authenticated" && input.authStatus === "unauthenticated";
    const authSignedIn =
      existing.last_auth_status === "unauthenticated" && input.authStatus === "authenticated";
    const identityMismatch = identitiesConflict(existing.identity_fingerprint, input.identity);

    if (authSignedOut || authSignedIn || identityMismatch) {
      yield* closeOpenCyclesForScope(input.scopeTargetKey, input.timestampIso, "authRotation");
      const nextEpochId = yield* generateEpochId;
      const nextFingerprint = authSignedOut ? null : serializeIdentityFields(input.identity);
      yield* sql`
        UPDATE usage_account_epochs
        SET
          epoch_id = ${nextEpochId},
          identity_fingerprint = ${nextFingerprint},
          last_auth_status = ${input.authStatus},
          updated_at = ${input.timestampIso}
        WHERE scope_target_key = ${input.scopeTargetKey}
      `;
      return nextEpochId;
    }

    const mergedFingerprint = mergeIdentityFields(existing.identity_fingerprint, input.identity);
    const nextAuthStatus = input.authStatus ?? existing.last_auth_status;
    if (
      mergedFingerprint !== existing.identity_fingerprint ||
      nextAuthStatus !== existing.last_auth_status
    ) {
      yield* sql`
        UPDATE usage_account_epochs
        SET
          identity_fingerprint = ${mergedFingerprint},
          last_auth_status = ${nextAuthStatus},
          updated_at = ${input.timestampIso}
        WHERE scope_target_key = ${input.scopeTargetKey}
      `;
    }
    return existing.epoch_id;
  });

  const recordSampleTx = Effect.fnUntraced(function* (
    input: RecordWindowSampleInput,
    nowMs: number,
  ) {
    const observedMs = parseIsoMs(input.observedAt) ?? nowMs;
    const observedAt = formatIsoMs(observedMs);
    const identity = normalizeIdentityFields(input.identity ?? {});
    const epochId = yield* resolveOrRotateEpoch({
      scopeTargetKey: input.scopeTargetKey,
      identity,
      authStatus: input.authStatus ?? null,
      timestampIso: observedAt,
    });
    const accountScopeKey = epochId;

    const openCycles = yield* sql<CycleRow>`
      SELECT *
      FROM usage_quota_cycles
      WHERE scope_target_key = ${input.scopeTargetKey}
        AND account_scope_key = ${accountScopeKey}
        AND window_id = ${input.window.id}
        AND closed_at IS NULL
      ORDER BY id DESC
      LIMIT 1
    `;
    const open = openCycles[0];

    // Never record probeFailed stale carryovers once now >= open.resetsAt (or without an active open cycle).
    if (input.probeFailed === true) {
      const openResetMs = open ? parseIsoMs(open.resets_at) : null;
      const sampleResetMs = parseIsoMs(input.window.resetsAt);
      const effectiveResetMs = openResetMs ?? sampleResetMs;
      if (
        open === undefined ||
        effectiveResetMs === null ||
        nowMs >= effectiveResetMs ||
        observedMs >= effectiveResetMs
      ) {
        return;
      }
      return;
    }

    const normalizedResetsAt = normalizeIso(input.window.resetsAt);
    const newResetMs = parseIsoMs(normalizedResetsAt);
    const usedPercent = Math.max(0, Math.min(100, input.window.usedPercent));
    const durationMins =
      input.window.windowDurationMins !== undefined &&
      Number.isFinite(input.window.windowDurationMins)
        ? Math.max(0, Math.trunc(input.window.windowDurationMins))
        : null;

    if (open !== undefined) {
      const lastObservedMs = Date.parse(open.last_observed_at);
      if (observedMs < lastObservedMs) {
        return;
      }
      if (
        observedAt === open.last_observed_at &&
        usedPercent === open.last_used_percent &&
        normalizedResetsAt === open.resets_at
      ) {
        return;
      }

      const openResetMs = parseIsoMs(open.resets_at);
      let shouldClose = false;
      if (openResetMs !== null && newResetMs !== null) {
        const resetAdvanced = newResetMs - openResetMs > RESET_JITTER_MS;
        const nearOrAfterReset = observedMs >= openResetMs - AT_RESET_THRESHOLD_MS;
        const resetPassed = observedMs >= openResetMs;
        const droppedAtReset =
          nearOrAfterReset && open.last_used_percent - usedPercent >= RESET_PERCENT_DROP_THRESHOLD;
        const droppedToZeroAfterUse =
          open.peak_used_percent > 0 &&
          usedPercent <= 1 &&
          open.last_used_percent > usedPercent &&
          (nearOrAfterReset || resetAdvanced);
        const midCycleRefill =
          open.peak_used_percent >= RESET_PERCENT_DROP_THRESHOLD &&
          usedPercent <= 1 &&
          open.last_used_percent - usedPercent >= MID_CYCLE_REFILL_DROP_THRESHOLD;
        if (open.peak_used_percent === 0 && usedPercent === 0) {
          // Unused 0% windows with rolling resetAt drift must never close and spawn phantom cycles.
          shouldClose = false;
        } else if (open.peak_used_percent === 0 && !resetPassed) {
          // First spend before the rolling placeholder reset passed locks this window cleanly.
          shouldClose = false;
        } else {
          shouldClose =
            droppedAtReset ||
            droppedToZeroAfterUse ||
            midCycleRefill ||
            (nearOrAfterReset && resetAdvanced);
        }
      } else if (openResetMs !== null && newResetMs === null) {
        shouldClose = observedMs > openResetMs && open.peak_used_percent > 0;
      }

      if (!shouldClose) {
        const nextResetsAt = normalizedResetsAt ?? open.resets_at;
        const nextDurationMins = durationMins ?? open.window_duration_mins;
        const nextPeak = Math.max(open.peak_used_percent, usedPercent);
        yield* sql`
          UPDATE usage_quota_cycles
          SET
            window_kind = ${input.window.kind},
            window_label = ${input.window.label},
            resets_at = ${nextResetsAt},
            window_duration_mins = ${nextDurationMins},
            peak_used_percent = ${nextPeak},
            last_used_percent = ${usedPercent},
            last_observed_at = ${observedAt},
            sample_count = ${open.sample_count + 1}
          WHERE id = ${open.id}
        `;
        yield* sql`
          INSERT INTO usage_quota_snapshots (
            environment_id,
            source_kind,
            scope_target_key,
            account_scope_key,
            driver,
            window_id,
            window_kind,
            window_label,
            used_percent,
            resets_at,
            window_duration_mins,
            observed_at,
            cycle_id
          )
          VALUES (
            ${input.environmentId ?? null},
            ${input.sourceKind},
            ${input.scopeTargetKey},
            ${accountScopeKey},
            ${input.driver},
            ${input.window.id},
            ${input.window.kind},
            ${input.window.label},
            ${usedPercent},
            ${nextResetsAt},
            ${nextDurationMins},
            ${observedAt},
            ${open.id}
          )
        `;
        return;
      }

      const closedAt =
        openResetMs !== null && observedMs >= openResetMs ? open.resets_at! : observedAt;
      const missedResetEnd =
        openResetMs !== null && openResetMs - lastObservedMs > AT_RESET_THRESHOLD_MS;
      const closedCompleteness: UsageQuotaCycleCompleteness =
        open.completeness === "partial" || missedResetEnd ? "partial" : "complete";
      yield* sql`
        UPDATE usage_quota_cycles
        SET closed_at = ${closedAt}, completeness = ${closedCompleteness}
        WHERE id = ${open.id}
      `;
    }

    const priorCycles = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM usage_quota_cycles
      WHERE scope_target_key = ${input.scopeTargetKey}
        AND account_scope_key = ${accountScopeKey}
        AND window_id = ${input.window.id}
    `;
    const hasPriorCycle = (priorCycles[0]?.count ?? 0) > 0;
    let initialCompleteness: UsageQuotaCycleCompleteness = "complete";
    if (!hasPriorCycle && newResetMs !== null && durationMins !== null && durationMins > 0) {
      const estimatedStartMs = newResetMs - durationMins * 60_000;
      if (observedMs - estimatedStartMs > AT_RESET_THRESHOLD_MS && usedPercent > 0) {
        initialCompleteness = "partial";
      }
    }

    const insertedCycles = yield* sql<{ readonly id: number }>`
      INSERT INTO usage_quota_cycles (
        source_kind,
        scope_target_key,
        account_scope_key,
        driver,
        window_id,
        window_kind,
        window_label,
        resets_at,
        window_duration_mins,
        started_at,
        closed_at,
        peak_used_percent,
        last_used_percent,
        last_observed_at,
        sample_count,
        completeness
      )
      VALUES (
        ${input.sourceKind},
        ${input.scopeTargetKey},
        ${accountScopeKey},
        ${input.driver},
        ${input.window.id},
        ${input.window.kind},
        ${input.window.label},
        ${normalizedResetsAt},
        ${durationMins},
        ${observedAt},
        ${null},
        ${usedPercent},
        ${usedPercent},
        ${observedAt},
        ${1},
        ${initialCompleteness}
      )
      RETURNING id
    `;
    const cycleId = insertedCycles[0]?.id;
    if (cycleId === undefined) return;
    yield* sql`
      INSERT INTO usage_quota_snapshots (
        environment_id,
        source_kind,
        scope_target_key,
        account_scope_key,
        driver,
        window_id,
        window_kind,
        window_label,
        used_percent,
        resets_at,
        window_duration_mins,
        observed_at,
        cycle_id
      )
      VALUES (
        ${input.environmentId ?? null},
        ${input.sourceKind},
        ${input.scopeTargetKey},
        ${accountScopeKey},
        ${input.driver},
        ${input.window.id},
        ${input.window.kind},
        ${input.window.label},
        ${usedPercent},
        ${normalizedResetsAt},
        ${durationMins},
        ${observedAt},
        ${cycleId}
      )
    `;
  });

  const recordLimitsBatch = Effect.fnUntraced(function* (input: {
    readonly environmentId: string | null;
    readonly sourceKind: UsageQuotaSourceKind;
    readonly scopeTargetKey: string;
    readonly driver: ProviderDriverKind;
    readonly limits: ServerProviderUsageLimits | undefined;
    readonly identity: {
      readonly email?: string | undefined;
      readonly workspaceId?: string | undefined;
    };
    readonly authStatus?: string | undefined;
    readonly nowMs: number;
  }) {
    const limits = input.limits;
    const identity = normalizeIdentityFields({
      ...input.identity,
      credentialFingerprint: limits?.credentialFingerprint,
    });
    const observedAt = limits?.checkedAt ?? formatIsoMs(input.nowMs);

    if (input.authStatus === "unauthenticated") {
      yield* resolveOrRotateEpoch({
        scopeTargetKey: input.scopeTargetKey,
        identity,
        authStatus: "unauthenticated",
        timestampIso: normalizeIso(observedAt) ?? formatIsoMs(input.nowMs),
      });
      return;
    }

    if (limits === undefined || limits.needsUsageAccess === true) {
      return;
    }
    const probeFailed = limits.unavailable?.reason === "probeFailed";
    if (limits.unavailable?.reason === "unsupported") {
      return;
    }
    if (probeFailed) {
      // Never record probeFailed carryovers; only preserve open cycles cleanly without stale advancement.
      return;
    }
    for (const window of limits.windows) {
      yield* recordSampleTx(
        {
          environmentId: input.environmentId,
          sourceKind: input.sourceKind,
          scopeTargetKey: input.scopeTargetKey,
          driver: input.driver,
          window,
          observedAt: limits.checkedAt,
          identity: {
            ...input.identity,
            credentialFingerprint: limits.credentialFingerprint,
          },
          authStatus: input.authStatus,
          probeFailed,
        },
        input.nowMs,
      );
    }
  });

  const recordWindowSample: UsageQuotaHistoryService["Service"]["recordWindowSample"] = Effect.fn(
    "UsageQuotaHistoryService.recordWindowSample",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* writeLock.withPermits(1)(
      sql.withTransaction(recordSampleTx(input, nowMs)).pipe(Effect.ignore),
    );
  });

  const recordProviderSnapshot: UsageQuotaHistoryService["Service"]["recordProviderSnapshot"] =
    Effect.fn("UsageQuotaHistoryService.recordProviderSnapshot")(function* (provider, options) {
      const settings = yield* settingsService.getSettings.pipe(Effect.option);
      if (Option.isSome(settings)) {
        const instanceConfig = settings.value.providerInstances[provider.instanceId];
        if (instanceConfig?.usageAccess === "denied") {
          return;
        }
      }
      const nowMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
      const scopeTargetKey = providerScopeTargetKey(provider.instanceId);
      yield* writeLock.withPermits(1)(
        sql
          .withTransaction(
            recordLimitsBatch({
              environmentId: options?.environmentId ?? null,
              sourceKind: "provider",
              scopeTargetKey,
              driver: provider.driver,
              limits: provider.usageLimits,
              identity: {
                email: provider.auth.email,
                workspaceId: provider.auth.workspaceId,
              },
              authStatus: provider.auth.status,
              nowMs,
            }),
          )
          .pipe(Effect.ignore),
      );
    });

  const recordLimitSourceSnapshot: UsageQuotaHistoryService["Service"]["recordLimitSourceSnapshot"] =
    Effect.fn("UsageQuotaHistoryService.recordLimitSourceSnapshot")(function* (source, options) {
      const settings = yield* settingsService.getSettings.pipe(Effect.option);
      if (Option.isSome(settings)) {
        if (source.kind === "codexCli") {
          if (!hasEnabledAllowedManagedCodex(settings.value)) return;
        } else if (!Object.hasOwn(settings.value.usageLimitSources, source.id)) {
          return;
        }
      }
      const nowMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
      yield* writeLock.withPermits(1)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              for (const account of source.accounts as readonly UsageLimitSourceAccount[]) {
                yield* recordLimitsBatch({
                  environmentId: options?.environmentId ?? null,
                  sourceKind: "usageLimitSource",
                  scopeTargetKey: `${usageLimitSourceScopeTargetKey(source.id)}:${account.id}`,
                  driver: account.driver,
                  limits: account.usageLimits,
                  identity: {
                    email: account.email,
                    workspaceId: account.workspaceId,
                  },
                  authStatus: "authenticated",
                  nowMs,
                });
              }
              for (const quotaAccount of source.quotaAccounts ?? []) {
                const driver =
                  source.kind === "codexCli"
                    ? ProviderDriverKind.make("codex")
                    : quotaAccount.providerInstanceId &&
                        Option.isSome(settings) &&
                        settings.value.providerInstances[quotaAccount.providerInstanceId] !==
                          undefined
                      ? settings.value.providerInstances[quotaAccount.providerInstanceId]!.driver
                      : ProviderDriverKind.make("codex");
                const scopeTargetKey =
                  quotaAccount.providerInstanceId !== undefined
                    ? providerScopeTargetKey(quotaAccount.providerInstanceId)
                    : `${usageLimitSourceScopeTargetKey(source.id)}:${quotaAccount.id}`;
                yield* recordLimitsBatch({
                  environmentId: options?.environmentId ?? null,
                  sourceKind:
                    quotaAccount.providerInstanceId !== undefined ? "provider" : "usageLimitSource",
                  scopeTargetKey,
                  driver,
                  limits: {
                    checkedAt: source.checkedAt,
                    windows: quotaAccount.windows,
                  },
                  identity: {},
                  authStatus: "authenticated",
                  nowMs,
                });
              }
            }),
          )
          .pipe(Effect.ignore),
      );
    });

  const recordAuthTransition: UsageQuotaHistoryService["Service"]["recordAuthTransition"] =
    Effect.fn("UsageQuotaHistoryService.recordAuthTransition")(function* (input) {
      const occurredAt =
        normalizeIso(input.occurredAt) ?? formatIsoMs(yield* Clock.currentTimeMillis);
      const identity = normalizeIdentityFields(input.identity ?? {});
      const authStatus = input.event === "onSignedIn" ? "authenticated" : "unauthenticated";
      yield* writeLock.withPermits(1)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              yield* closeOpenCyclesForScope(input.scopeTargetKey, occurredAt, "authRotation");
              const nextEpochId = yield* generateEpochId;
              const nextFingerprint =
                input.event === "onSignedIn" ? serializeIdentityFields(identity) : null;
              yield* sql`
                INSERT INTO usage_account_epochs (
                  scope_target_key,
                  epoch_id,
                  identity_fingerprint,
                  last_auth_status,
                  updated_at
                )
                VALUES (
                  ${input.scopeTargetKey},
                  ${nextEpochId},
                  ${nextFingerprint},
                  ${authStatus},
                  ${occurredAt}
                )
                ON CONFLICT (scope_target_key) DO UPDATE SET
                  epoch_id = excluded.epoch_id,
                  identity_fingerprint = excluded.identity_fingerprint,
                  last_auth_status = excluded.last_auth_status,
                  updated_at = excluded.updated_at
              `;
            }),
          )
          .pipe(Effect.ignore),
      );
    });

  const pruneExpired: UsageQuotaHistoryService["Service"]["pruneExpired"] = Effect.fn(
    "UsageQuotaHistoryService.pruneExpired",
  )(function* (nowMsOverride) {
    const settings = yield* settingsService.getSettings.pipe(Effect.option);
    const retention = Option.isSome(settings)
      ? settings.value.usageHistoryRetentionDays
      : DEFAULT_RETENTION_DAYS;
    if (retention === "unlimited") return 0;
    const nowMs = nowMsOverride ?? (yield* Clock.currentTimeMillis);
    const cutoffIso = formatIsoMs(Math.max(0, nowMs - retention * DAY_MS));
    return yield* writeLock.withPermits(1)(
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              DELETE FROM usage_quota_snapshots
              WHERE cycle_id IN (
                SELECT id FROM usage_quota_cycles
                WHERE (closed_at IS NOT NULL OR scope_target_key GLOB 'omp:*')
                  AND last_observed_at < ${cutoffIso}
              )
            `;
            const deleted = yield* sql<{ readonly id: number }>`
              DELETE FROM usage_quota_cycles
              WHERE (closed_at IS NOT NULL OR scope_target_key GLOB 'omp:*')
                AND last_observed_at < ${cutoffIso}
              RETURNING id
            `;
            if (deleted.length > 0) {
              yield* sql`
                DELETE FROM usage_account_epochs
                WHERE scope_target_key GLOB 'omp:*' AND NOT EXISTS (
                  SELECT 1 FROM usage_quota_cycles c
                  WHERE c.scope_target_key = usage_account_epochs.scope_target_key
                )
              `;
            }
            return deleted.length;
          }),
        )
        .pipe(Effect.orElseSucceed(() => 0)),
    );
  });

  const purgeScope: UsageQuotaHistoryService["Service"]["purgeScope"] = Effect.fn(
    "UsageQuotaHistoryService.purgeScope",
  )(function* (scopeTargetKey) {
    yield* writeLock.withPermits(1)(
      sql.withTransaction(purgeQuotaHistoryRows(sql, [scopeTargetKey])).pipe(Effect.ignore),
    );
  });

  const getHistory: UsageQuotaHistoryService["Service"]["getHistory"] = Effect.fn(
    "UsageQuotaHistoryService.getHistory",
  )(function* (input = {}) {
    const nowMs = yield* Clock.currentTimeMillis;
    const sinceIso = input.sinceTime !== undefined ? normalizeIso(input.sinceTime) : null;
    const untilIso = input.untilTime !== undefined ? normalizeIso(input.untilTime) : null;
    if (
      (input.sinceTime !== undefined && sinceIso === null) ||
      (input.untilTime !== undefined && untilIso === null) ||
      (sinceIso !== null && untilIso !== null && sinceIso > untilIso)
    ) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: "Quota history query requires valid sinceTime <= untilTime instants.",
      });
    }

    const scopeTargetKey = input.scopeTargetKey ?? null;
    const driver = input.driver ?? null;
    const includeSnapshots = input.includeSnapshots !== false;
    const zone = input.comparisonTimeZone;

    const minRows = yield* sql<{ readonly tracking_since: string | null }>`
      SELECT MIN(started_at) AS tracking_since
      FROM usage_quota_cycles
      WHERE (${scopeTargetKey} IS NULL OR scope_target_key = ${scopeTargetKey})
        AND (${driver} IS NULL OR driver = ${driver})
    `.pipe(
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Failed to read quota tracking start timestamp.",
            cause,
          }),
      ),
    );

    const cycleRows = yield* sql<CycleRow>`
      SELECT *
      FROM usage_quota_cycles
      WHERE (${scopeTargetKey} IS NULL OR scope_target_key = ${scopeTargetKey})
        AND (${driver} IS NULL OR driver = ${driver})
        AND (${untilIso} IS NULL OR started_at <= ${untilIso})
        AND (${sinceIso} IS NULL OR closed_at IS NULL OR last_observed_at >= ${sinceIso} OR closed_at >= ${sinceIso})
      ORDER BY started_at DESC, id DESC
    `.pipe(
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Failed to read quota cycles.",
            cause,
          }),
      ),
    );

    const epochRows = yield* sql<EpochRow>`
      SELECT scope_target_key, epoch_id, identity_fingerprint, last_auth_status, updated_at
      FROM usage_account_epochs
      WHERE (${scopeTargetKey} IS NULL OR scope_target_key = ${scopeTargetKey})
    `.pipe(
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Failed to read account epochs.",
            cause,
          }),
      ),
    );

    // Use the cycle/time index even when snapshot retention is unlimited.
    const comparisonSince = formatIsoMs(nowMs - 2 * WEEK_MS);
    const comparisonFilter =
      !includeSnapshots && zone !== undefined
        ? sql`AND cycle_id IN (
              SELECT c.id FROM usage_quota_cycles c
              JOIN usage_account_epochs e ON e.scope_target_key = c.scope_target_key
                AND e.epoch_id = c.account_scope_key
              WHERE c.last_observed_at >= ${comparisonSince}
            )
            AND observed_at BETWEEN ${comparisonSince} AND ${formatIsoMs(nowMs)}`
        : sql``;
    const readSnapshots = includeSnapshots || zone !== undefined;
    const snapshotRows = readSnapshots
      ? yield* sql<SnapshotRow>`
          SELECT *
          FROM usage_quota_snapshots
          WHERE (${scopeTargetKey} IS NULL OR scope_target_key = ${scopeTargetKey})
            AND (${driver} IS NULL OR driver = ${driver})
            AND (${sinceIso} IS NULL OR observed_at >= ${sinceIso})
            AND (${untilIso} IS NULL OR observed_at <= ${untilIso})
            ${comparisonFilter}
          ORDER BY observed_at ASC, id ASC
        `.pipe(
          Effect.mapError(
            (cause) =>
              new UsageReadError({
                reason: "scanFailed",
                detail: "Failed to read quota snapshots.",
                cause,
              }),
          ),
        )
      : ([] as readonly SnapshotRow[]);

    const visibleCycleRows = cycleRows.filter((row) => !isPhantomRollingZeroCycle(row));
    const cycles: UsageQuotaCycle[] = visibleCycleRows.map((row) => {
      const obs = formatQuotaObservation(
        row.last_used_percent,
        row.last_observed_at,
        row.resets_at,
        nowMs,
      );
      return {
        id: row.id,
        sourceKind: row.source_kind,
        scopeTargetKey: row.scope_target_key,
        accountScopeKey: row.account_scope_key,
        driver: ProviderDriverKind.make(row.driver),
        windowId: row.window_id,
        windowKind: row.window_kind,
        windowLabel: row.window_label,
        resetsAt: row.resets_at,
        windowDurationMins: row.window_duration_mins,
        startedAt: row.started_at,
        closedAt: row.closed_at,
        peakUsedPercent: row.peak_used_percent,
        lastUsedPercent: row.last_used_percent,
        lastObservedAt: row.last_observed_at,
        sampleCount: row.sample_count,
        completeness: row.completeness,
        msBeforeReset: obs.msBeforeReset,
        observationBadgeKind: obs.observationBadgeKind,
        observationLabel: obs.observationLabel,
        capacityStatus: "unavailable",
      };
    });

    const publicRows = includeSnapshots ? snapshotRows : [];
    const snapshots: UsageQuotaSnapshotPoint[] = publicRows.map((row) => ({
      id: row.id,
      environmentId: row.environment_id,
      sourceKind: row.source_kind,
      scopeTargetKey: row.scope_target_key,
      accountScopeKey: row.account_scope_key,
      driver: ProviderDriverKind.make(row.driver),
      windowId: row.window_id,
      windowKind: row.window_kind,
      windowLabel: row.window_label,
      usedPercent: row.used_percent,
      resetsAt: row.resets_at,
      windowDurationMins: row.window_duration_mins,
      observedAt: row.observed_at,
      cycleId: row.cycle_id,
    }));

    const scopeRangeRows = yield* sql<{
      readonly scope_target_key: string;
      readonly source_kind: UsageQuotaSourceKind;
      readonly driver: string;
      readonly tracking_since: string | null;
      readonly last_observed_at: string | null;
    }>`
      SELECT
        scope_target_key,
        MAX(source_kind) AS source_kind,
        MAX(driver) AS driver,
        MIN(started_at) AS tracking_since,
        MAX(last_observed_at) AS last_observed_at
      FROM usage_quota_cycles
      WHERE (${scopeTargetKey} IS NULL OR scope_target_key = ${scopeTargetKey})
        AND (${driver} IS NULL OR driver = ${driver})
      GROUP BY scope_target_key
    `.pipe(
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Failed to read quota scope bounds.",
            cause,
          }),
      ),
    );

    const epochMap = new Map(epochRows.map((row) => [row.scope_target_key, row] as const));
    const scopes: UsageQuotaHistoryScope[] = [];
    for (const stats of scopeRangeRows) {
      const epoch = epochMap.get(stats.scope_target_key);
      if (epoch === undefined) continue;
      scopes.push({
        sourceKind: stats.source_kind,
        scopeTargetKey: stats.scope_target_key,
        driver: ProviderDriverKind.make(stats.driver),
        epochId: epoch.epoch_id,
        identityFingerprint: epoch.identity_fingerprint,
        lastAuthStatus: epoch.last_auth_status,
        trackingSince: stats.tracking_since,
        lastObservedAt: stats.last_observed_at,
        capacityStatus: "unavailable",
      });
    }

    const openCycleIds = cycles
      .filter(
        (cycle) =>
          cycle.closedAt === null &&
          epochMap.get(cycle.scopeTargetKey)?.epoch_id === cycle.accountScopeKey,
      )
      .map((cycle) => cycle.id);
    const openCycleResetAnchors = new Map<
      string,
      { readonly startMs: number; readonly refilled: boolean }
    >();
    if (openCycleIds.length > 0 && (includeSnapshots || input.includeTokenEfficiency === true)) {
      const openSnapRows = readSnapshots
        ? snapshotRows.filter((row) => openCycleIds.includes(row.cycle_id))
        : yield* sql<SnapshotRow>`
            SELECT *
            FROM usage_quota_snapshots
            WHERE cycle_id IN ${sql.in(openCycleIds)}
            ORDER BY observed_at ASC, id ASC
          `.pipe(Effect.orElseSucceed(() => [] as readonly SnapshotRow[]));
      const snapsByCycle = new Map<number, SnapshotRow[]>();
      for (const row of openSnapRows) {
        const list = snapsByCycle.get(row.cycle_id);
        if (list) list.push(row);
        else snapsByCycle.set(row.cycle_id, [row]);
      }
      for (const cycle of cycles) {
        if (
          cycle.closedAt !== null ||
          epochMap.get(cycle.scopeTargetKey)?.epoch_id !== cycle.accountScopeKey
        ) {
          continue;
        }
        const snaps = snapsByCycle.get(cycle.id);
        if (!snaps || snaps.length === 0) continue;
        let anchorMs: number | null = null;
        let refilled = false;
        const first = snaps[0]!;
        if (first.used_percent === 0) {
          anchorMs = parseIsoMs(first.observed_at);
        }
        for (let i = 1; i < snaps.length; i++) {
          const prev = snaps[i - 1]!;
          const curr = snaps[i]!;
          if (
            prev.used_percent >= RESET_PERCENT_DROP_THRESHOLD &&
            curr.used_percent <= 1 &&
            prev.used_percent - curr.used_percent >= MID_CYCLE_REFILL_DROP_THRESHOLD
          ) {
            const ms = parseIsoMs(curr.observed_at);
            if (ms !== null) {
              anchorMs = ms;
              refilled = true;
            }
          } else if (
            !refilled &&
            anchorMs !== null &&
            prev.used_percent === 0 &&
            curr.used_percent === 0
          ) {
            const ms = parseIsoMs(curr.observed_at);
            if (ms !== null) anchorMs = ms;
          }
        }
        if (anchorMs !== null) {
          openCycleResetAnchors.set(`${cycle.scopeTargetKey}\0${cycle.windowId}`, {
            startMs: anchorMs,
            refilled,
          });
        }
      }
    }

    return {
      trackingSince: minRows[0]?.tracking_since ?? null,
      capacityStatus: "unavailable",
      generatedAt: formatIsoMs(nowMs),
      scopes,
      cycles,
      snapshots,
      ...(zone === undefined ? {} : comparisonChanges(nowMs, zone, cycles, epochMap, snapshotRows)),
      ...(openCycleResetAnchors.size > 0 ? { openCycleResetAnchors } : {}),
    } satisfies HistoryWithIntervals;
  }, NodeSqliteClient.readOnly);

  return UsageQuotaHistoryService.of({
    recordProviderSnapshot,
    recordLimitSourceSnapshot,
    recordWindowSample,
    recordAuthTransition,
    pruneExpired,
    purgeScope,
    getHistory,
  });
});

export const layer = Layer.effect(UsageQuotaHistoryService, make).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);
