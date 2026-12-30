/**
 * Dedicated Software Factory subscription pool (docs/internals/27_shared-factory-server.md).
 * Modeled on sentinel-server's pool/rest tracking without API keys or HTTP credential proxies.
 */
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderInstanceConfigMap,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { providerLimitFromFailure, type ProviderLimitReason } from "./ProviderFailover.ts";

export type SubscriptionEventType = "resting" | "all_resting" | "all_resting_averted";

export interface SubscriptionEventRow {
  readonly id: number;
  readonly at: number;
  readonly event: SubscriptionEventType;
  readonly instanceId: string;
  readonly label: string;
  readonly source: string;
  readonly failureClass: string;
  readonly reason: string;
  readonly resumeAt: number | null;
}

export interface FactoryPoolSelection {
  readonly _tag: "selected";
  readonly modelSelection: ModelSelection;
  readonly failoverFrom?: ProviderInstanceId | undefined;
}

export interface FactoryPoolAllResting {
  readonly _tag: "all_resting";
  readonly earliestResumeAtMs: number;
  readonly modelSelection: ModelSelection;
}

export type FactoryPoolDecision = FactoryPoolSelection | FactoryPoolAllResting;

export interface SubscriptionAlertEvent {
  readonly kind: "signed_out" | "all_resting";
  readonly instanceId: string;
  readonly label: string;
  readonly reason: string;
  readonly resumeAtMs: number | null;
}

const COOLDOWN_MS: Record<ProviderLimitReason, number> = {
  usage_limit: 60 * 60 * 1000,
  rate_limit: 5 * 60 * 1000,
  overloaded: 60 * 1000,
  quota: 6 * 60 * 60 * 1000,
  auth: 6 * 60 * 60 * 1000,
};

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/gu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/giu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
  /\b(?:xox[a-z]|ghp_|ghs_|github_pat_|tskey-)[A-Za-z0-9_-]{10,}\b/gu,
];

/** Removes token-like substrings before storing or logging a failure reason. */
function scrubSubscriptionReason(reason: string): string {
  let cleaned = reason.replace(/[\r\n]+/gu, " ").trim();
  for (const pattern of SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, "[redacted]");
  }
  return cleaned.slice(0, 240);
}

interface InstanceRestState {
  readonly untilMs: number;
  readonly reason: ProviderLimitReason;
  readonly detail: string;
  readonly restedAtMs: number;
}

export class FactorySubscriptionPool extends Context.Service<
  FactorySubscriptionPool,
  {
    /**
     * Resolves a workflow step's model selection against the dedicated `visibility: "factory"`
     * subscription pool, preserving per-run sticky affinity and failing over around resting slots.
     */
    readonly selectForWorkflow: (input: {
      readonly requested: ModelSelection;
      readonly runId: string;
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly providerInstances: ProviderInstanceConfigMap;
      readonly allowPoolFailoverFromShared?: boolean | undefined;
    }) => Effect.Effect<FactoryPoolDecision>;
    /** Records a completed turn so any stale rest for that instance is cleared. */
    readonly recordSuccess: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly runId?: string | undefined;
    }) => Effect.Effect<void>;
    /** Classifies and records a failed turn, resting the instance if it hit a limit or auth error. */
    readonly recordFailure: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly label: string;
      readonly source: string;
      readonly failure: OrchestrationV2ProviderFailure | null;
      readonly detail: string;
      readonly poolInstanceIds?: ReadonlyArray<ProviderInstanceId> | undefined;
    }) => Effect.Effect<boolean>;
    /** Returns recent token-scrubbed subscription events from SQLite (newest first). */
    readonly listEvents: (input?: {
      readonly sinceSec?: number | undefined;
      readonly untilSec?: number | undefined;
      readonly instanceId?: string | undefined;
      readonly event?: SubscriptionEventType | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<SubscriptionEventRow>>;
    /** Current in-memory rest snapshot for diagnostics. */
    readonly restingSnapshot: Effect.Effect<ReadonlyMap<ProviderInstanceId, InstanceRestState>>;
  }
>()("t3/provider/FactorySubscriptionPool") {}

const isReadyProvider = (provider: ServerProvider | undefined): provider is ServerProvider =>
  provider !== undefined &&
  provider.enabled &&
  provider.installed &&
  provider.status !== "error" &&
  provider.status !== "disabled" &&
  provider.auth.status !== "unauthenticated";

export const makeFactorySubscriptionPool = Effect.fn("FactorySubscriptionPool.make")(
  function* (options?: {
    readonly onAlert?: ((alert: SubscriptionAlertEvent) => Effect.Effect<void>) | undefined;
  }) {
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
    const lock = yield* Semaphore.make(1);
    const resting = new Map<ProviderInstanceId, InstanceRestState>();
    const uses = new Map<ProviderInstanceId, number>();
    const stickyByRun = new Map<string, ProviderInstanceId>();
    const alertedUntil = new Map<string, number>();

    const persistEvent = Effect.fnUntraced(function* (row: {
      readonly atMs: number;
      readonly event: SubscriptionEventType;
      readonly instanceId: string;
      readonly label: string;
      readonly source: string;
      readonly failureClass: string;
      readonly reason: string;
      readonly resumeAtMs: number | null;
    }) {
      const atSec = Math.floor(row.atMs / 1000);
      const resumeAtSec = row.resumeAtMs === null ? null : Math.floor(row.resumeAtMs / 1000);
      const safeReason = scrubSubscriptionReason(row.reason);
      yield* Effect.logWarning("subscription_event", {
        event: row.event,
        instanceId: row.instanceId,
        label: row.label,
        source: row.source,
        class: row.failureClass,
        resumeAt: resumeAtSec,
        reason: safeReason,
      });
      if (sql._tag === "None") return;
      yield* sql.value`
      INSERT INTO subscription_events (at, event, instance_id, label, source, failure_class, reason, resume_at)
      VALUES (${atSec}, ${row.event}, ${row.instanceId}, ${row.label}, ${row.source}, ${row.failureClass}, ${safeReason}, ${resumeAtSec})
    `.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not persist subscription_event row", { cause }),
        ),
      );
    });

    const emitAlertOnce = Effect.fnUntraced(function* (
      dedupeKey: string,
      untilMs: number,
      alert: SubscriptionAlertEvent,
    ) {
      const prev = alertedUntil.get(dedupeKey) ?? 0;
      if (prev >= untilMs) return;
      alertedUntil.set(dedupeKey, untilMs);
      if (options?.onAlert) {
        yield* options.onAlert(alert);
      }
    });

    const isRestingAt = (instanceId: ProviderInstanceId, nowMs: number) => {
      const state = resting.get(instanceId);
      if (state === undefined) return false;
      if (state.untilMs <= nowMs) {
        resting.delete(instanceId);
        return false;
      }
      return true;
    };

    const selectForWorkflow: FactorySubscriptionPool["Service"]["selectForWorkflow"] = Effect.fn(
      "FactorySubscriptionPool.selectForWorkflow",
    )(function* (input) {
      const nowMs = yield* Clock.currentTimeMillis;
      const byId = new Map(input.providers.map((p) => [p.instanceId, p]));
      const requestedConfig = input.providerInstances[input.requested.instanceId];
      const requestedProvider = byId.get(input.requested.instanceId);
      const isFactoryRequested = requestedConfig?.visibility === "factory";

      // Non-factory, non-shared-failover requests pass straight through unchanged.
      if (!isFactoryRequested) {
        const primaryHealthy =
          isReadyProvider(requestedProvider) && !isRestingAt(input.requested.instanceId, nowMs);
        if (primaryHealthy || !input.allowPoolFailoverFromShared) {
          return { _tag: "selected" as const, modelSelection: input.requested };
        }
      }

      // Collect ready dedicated factory instances (same driver when the requested instance is factory;
      // any ready factory instance when failing over from an offline shared on-prem model).
      const targetDriver = isFactoryRequested
        ? (requestedConfig?.driver ?? requestedProvider?.driver)
        : undefined;
      const factoryPool = input.providers.filter((provider) => {
        const cfg = input.providerInstances[provider.instanceId];
        if (cfg?.visibility !== "factory") return false;
        if (!isReadyProvider(provider)) return false;
        if (targetDriver !== undefined && provider.driver !== targetDriver) return false;
        return true;
      });

      if (factoryPool.length === 0) {
        return { _tag: "selected" as const, modelSelection: input.requested };
      }

      const healthy = factoryPool.filter((provider) => !isRestingAt(provider.instanceId, nowMs));
      if (healthy.length > 0) {
        const stickyId = stickyByRun.get(input.runId);
        const sticky = stickyId ? healthy.find((p) => p.instanceId === stickyId) : undefined;
        const requestedHealthy = healthy.find((p) => p.instanceId === input.requested.instanceId);
        const chosen =
          sticky ??
          requestedHealthy ??
          healthy.toSorted(
            (a, b) => (uses.get(a.instanceId) ?? 0) - (uses.get(b.instanceId) ?? 0),
          )[0]!;

        stickyByRun.set(input.runId, chosen.instanceId);
        uses.set(chosen.instanceId, (uses.get(chosen.instanceId) ?? 0) + 1);
        const model =
          chosen.driver === requestedProvider?.driver
            ? input.requested.model
            : (chosen.models[0]?.slug ?? input.requested.model);
        const failoverFrom =
          chosen.instanceId === input.requested.instanceId ? undefined : input.requested.instanceId;
        return {
          _tag: "selected" as const,
          modelSelection: {
            ...input.requested,
            instanceId: chosen.instanceId,
            model,
          },
          ...(failoverFrom === undefined ? {} : { failoverFrom }),
        };
      }

      // Every pooled factory subscription is resting: record and alert once per window.
      let earliestResumeAtMs = Number.POSITIVE_INFINITY;
      let earliestInstance = factoryPool[0]!;
      for (const provider of factoryPool) {
        const untilMs = resting.get(provider.instanceId)?.untilMs ?? nowMs + COOLDOWN_MS.rate_limit;
        if (untilMs < earliestResumeAtMs) {
          earliestResumeAtMs = untilMs;
          earliestInstance = provider;
        }
      }
      yield* persistEvent({
        atMs: nowMs,
        event: "all_resting",
        instanceId: "*",
        label: factoryPool.map((p) => p.displayName ?? p.instanceId).join(", "),
        source: "workflow",
        failureClass: "all_resting",
        reason: "Every dedicated factory subscription is currently resting.",
        resumeAtMs: earliestResumeAtMs,
      });
      yield* emitAlertOnce("all_resting", earliestResumeAtMs, {
        kind: "all_resting",
        instanceId: "*",
        label: factoryPool.map((p) => p.displayName ?? p.instanceId).join(", "),
        reason: "Every dedicated Software Factory subscription is resting.",
        resumeAtMs: earliestResumeAtMs,
      });
      return {
        _tag: "all_resting" as const,
        earliestResumeAtMs,
        modelSelection: {
          ...input.requested,
          instanceId: earliestInstance.instanceId,
        },
      };
    }, lock.withPermits(1));

    const recordSuccess: FactorySubscriptionPool["Service"]["recordSuccess"] = (input) =>
      Effect.sync(() => {
        resting.delete(input.instanceId);
        alertedUntil.delete(`signed_out:${input.instanceId}`);
        if (input.runId !== undefined) {
          stickyByRun.set(input.runId, input.instanceId);
        }
      }).pipe(lock.withPermits(1), Effect.withSpan("FactorySubscriptionPool.recordSuccess"));

    const recordFailure: FactorySubscriptionPool["Service"]["recordFailure"] = Effect.fn(
      "FactorySubscriptionPool.recordFailure",
    )(function* (input) {
      const limit = providerLimitFromFailure(input.failure);
      if (limit === null) return false;
      const nowMs = yield* Clock.currentTimeMillis;
      const parsedReset = limit.resetAt === null ? Number.NaN : Date.parse(limit.resetAt);
      const untilMs =
        Number.isFinite(parsedReset) && parsedReset > nowMs
          ? parsedReset
          : nowMs + COOLDOWN_MS[limit.reason];

      resting.set(input.instanceId, {
        untilMs,
        reason: limit.reason,
        detail: scrubSubscriptionReason(input.detail),
        restedAtMs: nowMs,
      });

      yield* persistEvent({
        atMs: nowMs,
        event: "resting",
        instanceId: input.instanceId,
        label: input.label,
        source: input.source,
        failureClass: limit.reason,
        reason: input.detail || limit.reason,
        resumeAtMs: untilMs,
      });

      if (limit.reason === "auth") {
        yield* emitAlertOnce(`signed_out:${input.instanceId}`, untilMs, {
          kind: "signed_out",
          instanceId: input.instanceId,
          label: input.label,
          reason: scrubSubscriptionReason(input.detail || "Authentication failed"),
          resumeAtMs: untilMs,
        });
      }

      if (
        input.poolInstanceIds !== undefined &&
        input.poolInstanceIds.length > 0 &&
        input.poolInstanceIds.every((id) => isRestingAt(id, nowMs))
      ) {
        const earliest = Math.min(
          ...input.poolInstanceIds.map((id) => resting.get(id)?.untilMs ?? untilMs),
        );
        yield* emitAlertOnce("all_resting", earliest, {
          kind: "all_resting",
          instanceId: "*",
          label: input.poolInstanceIds.join(", "),
          reason: "Every dedicated Software Factory subscription is resting.",
          resumeAtMs: earliest,
        });
      }
      return true;
    }, lock.withPermits(1));

    const listEvents: FactorySubscriptionPool["Service"]["listEvents"] = Effect.fn(
      "FactorySubscriptionPool.listEvents",
    )(function* (input) {
      if (sql._tag === "None") return [];
      const limit = Math.min(Math.max(input?.limit ?? 100, 1), 500);
      const sinceSec = input?.sinceSec ?? 0;
      const untilSec = input?.untilSec ?? Number.MAX_SAFE_INTEGER;
      const instanceId = input?.instanceId ?? null;
      const event = input?.event ?? null;
      const rows = yield* sql.value<{
        readonly id: number;
        readonly at: number;
        readonly event: SubscriptionEventType;
        readonly instance_id: string;
        readonly label: string;
        readonly source: string;
        readonly failure_class: string;
        readonly reason: string;
        readonly resume_at: number | null;
      }>`
      SELECT id, at, event, instance_id, label, source, failure_class, reason, resume_at
      FROM subscription_events
      WHERE at >= ${sinceSec}
        AND at <= ${untilSec}
        AND (${instanceId} IS NULL OR instance_id = ${instanceId})
        AND (${event} IS NULL OR event = ${event})
      ORDER BY at DESC, id DESC
      LIMIT ${limit}
    `.pipe(Effect.orElseSucceed(() => []));
      return rows.map((row) => ({
        id: row.id,
        at: row.at,
        event: row.event,
        instanceId: row.instance_id,
        label: row.label,
        source: row.source,
        failureClass: row.failure_class,
        reason: row.reason,
        resumeAt: row.resume_at,
      }));
    });

    const restingSnapshot = Effect.sync(
      () => new Map(resting) as ReadonlyMap<ProviderInstanceId, InstanceRestState>,
    );

    return FactorySubscriptionPool.of({
      selectForWorkflow,
      recordSuccess,
      recordFailure,
      listEvents,
      restingSnapshot,
    });
  },
);

export const layer = Layer.effect(FactorySubscriptionPool, makeFactorySubscriptionPool());
