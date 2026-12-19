import {
  EnvironmentId,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderQuotaPoolConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  chooseRotatedProviderInstance,
  providerIdentityInput,
  resolveAccountIdentities,
} from "@t3tools/shared/accountRotation";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../serverSettings.ts";

const DEFAULT_COOLDOWN_FALLBACK_MS = 15 * 60_000;
const MAX_COOLDOWN_MS = 7 * 24 * 60 * 60_000;

// Honors agentes.chat ADR 0032 when automatic account rotation failover is disabled:
// any completed or running side-effecting tool blocks auto-failover and auto-resume.
// When accountRotation.enabled && accountRotation.autoSwitchOnUsageLimit are both on,
// UsageLimitRecoveryWorker performs an explicit handoff failover with a workspace/git warning.
const SIDE_EFFECT_ITEM_TYPES = [
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "dynamic_tool_call",
  "dynamic_tool",
] as const;

const SIDE_EFFECT_ITEM_STATUSES = ["completed", "running"] as const;
const SIDE_EFFECT_ATTEMPTED_ITEM_STATUSES = [
  "completed",
  "running",
  "failed",
  "interrupted",
] as const;

export class ProviderQuotaPoolError extends Schema.TaggedError<ProviderQuotaPoolError>()(
  "ProviderQuotaPoolError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Provider quota pool ${this.operation} failed.`;
  }
}

export type QuotaPoolFailoverDecision =
  | {
      readonly action: "failover";
      readonly targetInstanceId: ProviderInstanceId;
    }
  | {
      readonly action: "park_for_owner";
      readonly reason: "side_effects_executed" | "pool_disabled" | "no_healthy_instance";
      readonly suggestedInstanceId: ProviderInstanceId | null;
    };

interface InstancePoolState {
  readonly cooldownUntilMs: number;
  readonly reason: string;
  readonly activeRuns: number;
}

interface PoolRuntimeState {
  readonly instances: ReadonlyMap<ProviderInstanceId, InstancePoolState>;
  readonly roundRobinCursor: ReadonlyMap<ProviderDriverKind, number>;
}

const initialRuntimeState = (): PoolRuntimeState => ({
  instances: new Map(),
  roundRobinCursor: new Map(),
});

const isEntryInCooldown = (entry: InstancePoolState | undefined, nowMs: number): boolean =>
  entry !== undefined && entry.cooldownUntilMs > nowMs;

const computeCooldownUntilMs = (
  resetAtIso: string | null | undefined,
  nowMs: number,
  fallbackMs: number,
): number => {
  if (typeof resetAtIso === "string" && resetAtIso.trim().length > 0) {
    const parsed = Date.parse(resetAtIso);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      return Math.min(parsed, nowMs + MAX_COOLDOWN_MS);
    }
  }
  return nowMs + fallbackMs;
};

const uniqueInstances = (
  instanceIds: ReadonlyArray<ProviderInstanceId>,
): ReadonlyArray<ProviderInstanceId> => {
  const seen = new Set<ProviderInstanceId>();
  const result: Array<ProviderInstanceId> = [];
  for (const id of instanceIds) {
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
};

const pickBalancedInstance = (input: {
  readonly state: PoolRuntimeState;
  readonly provider: ProviderDriverKind;
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly excludeInstanceId?: ProviderInstanceId;
  readonly nowMs: number;
}): {
  readonly selected: ProviderInstanceId | null;
  readonly nextCursor: number | null;
} => {
  const ordered = uniqueInstances(input.instanceIds);
  if (ordered.length === 0) {
    return { selected: null, nextCursor: null };
  }

  const healthyIndices: Array<number> = [];
  for (let index = 0; index < ordered.length; index++) {
    const candidate = ordered[index]!;
    if (candidate === input.excludeInstanceId) continue;
    if (!isEntryInCooldown(input.state.instances.get(candidate), input.nowMs)) {
      healthyIndices.push(index);
    }
  }

  if (healthyIndices.length === 0) {
    return { selected: null, nextCursor: null };
  }

  let minActiveRuns = Number.POSITIVE_INFINITY;
  for (const index of healthyIndices) {
    const activeRuns = input.state.instances.get(ordered[index]!)?.activeRuns ?? 0;
    if (activeRuns < minActiveRuns) {
      minActiveRuns = activeRuns;
    }
  }

  const tiedIndices = new Set(
    healthyIndices.filter(
      (index) => (input.state.instances.get(ordered[index]!)?.activeRuns ?? 0) === minActiveRuns,
    ),
  );

  const startCursor = (input.state.roundRobinCursor.get(input.provider) ?? 0) % ordered.length;
  for (let offset = 0; offset < ordered.length; offset++) {
    const index = (startCursor + offset) % ordered.length;
    if (tiedIndices.has(index)) {
      return {
        selected: ordered[index]!,
        nextCursor: (index + 1) % ordered.length,
      };
    }
  }

  return { selected: null, nextCursor: null };
};

export class ProviderQuotaPoolService extends Context.Service<
  ProviderQuotaPoolService,
  {
    readonly recordUsageLimit: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly resetAtIso?: string | null;
      readonly failedAtMs?: number;
      readonly nowMs?: number;
    }) => Effect.Effect<void>;
    readonly isInCooldown: (
      instanceId: ProviderInstanceId,
      nowMs?: number,
    ) => Effect.Effect<boolean>;
    readonly getCooldownInstanceIds: (
      nowMs?: number,
    ) => Effect.Effect<ReadonlySet<ProviderInstanceId>>;
    readonly getNextCooldownExpiryMs: (nowMs?: number) => Effect.Effect<number | null>;
    readonly getActiveRunCounts: () => Effect.Effect<ReadonlyMap<ProviderInstanceId, number>>;
    readonly recordRunStarted: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly recordRunEnded: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly selectInstanceForDelegation: (input: {
      readonly provider: ProviderDriverKind;
      readonly preferredInstanceId?: ProviderInstanceId;
      readonly model?: string;
      readonly projectId?: ProjectId | null;
      readonly providers?: ReadonlyArray<ServerProvider>;
      readonly nowMs?: number;
    }) => Effect.Effect<ProviderInstanceId | null>;
    readonly hasExecutedSideEffects: (
      runId: string,
      options?: { readonly includeFailed?: boolean },
    ) => Effect.Effect<boolean, ProviderQuotaPoolError>;
    readonly selectFailoverInstance: (input: {
      readonly provider: ProviderDriverKind;
      readonly failedInstanceId: ProviderInstanceId;
      readonly failedRunId: string;
      readonly resetAtIso?: string | null;
      readonly nowMs?: number;
    }) => Effect.Effect<QuotaPoolFailoverDecision, ProviderQuotaPoolError>;
  }
>()("t3/quotaPool/ProviderQuotaPoolService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const stateRef = yield* Ref.make<PoolRuntimeState>(initialRuntimeState());

  const resolveNowMs = (nowMs?: number): Effect.Effect<number> =>
    nowMs !== undefined ? Effect.succeed(nowMs) : Clock.currentTimeMillis;

  const setCooldownUntil = (instanceId: ProviderInstanceId, cooldownUntilMs: number) =>
    Ref.update(stateRef, (state) => {
      const nextInstances = new Map(state.instances);
      const previous = nextInstances.get(instanceId);
      nextInstances.set(instanceId, {
        cooldownUntilMs: Math.max(previous?.cooldownUntilMs ?? 0, cooldownUntilMs),
        reason: "usage_limit",
        activeRuns: previous?.activeRuns ?? 0,
      });
      return { ...state, instances: nextInstances };
    });

  const setCooldown = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly resetAtIso?: string | null | undefined;
    readonly nowMs: number;
    readonly fallbackMs: number;
  }): Effect.Effect<void> =>
    setCooldownUntil(
      input.instanceId,
      computeCooldownUntilMs(input.resetAtIso, input.nowMs, input.fallbackMs),
    );

  const recordUsageLimit = Effect.fn("ProviderQuotaPoolService.recordUsageLimit")(
    function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly resetAtIso?: string | null;
      readonly failedAtMs?: number;
      readonly nowMs?: number;
    }) {
      const now = yield* resolveNowMs(input.nowMs);
      if (typeof input.resetAtIso === "string" && input.resetAtIso.trim().length > 0) {
        const parsed = Date.parse(input.resetAtIso);
        if (Number.isFinite(parsed)) {
          if (parsed <= now) return;
          yield* setCooldownUntil(input.instanceId, Math.min(parsed, now + MAX_COOLDOWN_MS));
          return;
        }
      }
      const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
      let fallbackMs = DEFAULT_COOLDOWN_FALLBACK_MS;
      if (settings !== null) {
        for (const pool of Object.values(settings.providerQuotaPools) as ReadonlyArray<
          ProviderQuotaPoolConfig | undefined
        >) {
          if (pool?.instanceIds.includes(input.instanceId)) {
            fallbackMs = pool.cooldownFallbackMs;
            break;
          }
        }
      }
      const cooldownUntilMs = (input.failedAtMs ?? now) + fallbackMs;
      if (cooldownUntilMs <= now) return;
      yield* setCooldownUntil(input.instanceId, cooldownUntilMs);
    },
  );

  const isInCooldown = Effect.fn("ProviderQuotaPoolService.isInCooldown")(function* (
    instanceId: ProviderInstanceId,
    nowMs?: number,
  ) {
    const now = yield* resolveNowMs(nowMs);
    const state = yield* Ref.get(stateRef);
    return isEntryInCooldown(state.instances.get(instanceId), now);
  });

  const getCooldownInstanceIds = Effect.fn("ProviderQuotaPoolService.getCooldownInstanceIds")(
    function* (nowMs?: number) {
      const now = yield* resolveNowMs(nowMs);
      const state = yield* Ref.get(stateRef);
      const cooling = new Set<ProviderInstanceId>();
      for (const [instanceId, entry] of state.instances) {
        if (isEntryInCooldown(entry, now)) cooling.add(instanceId);
      }
      return cooling;
    },
  );

  const getNextCooldownExpiryMs = Effect.fn("ProviderQuotaPoolService.getNextCooldownExpiryMs")(
    function* (nowMs?: number) {
      const now = yield* resolveNowMs(nowMs);
      const state = yield* Ref.get(stateRef);
      let earliest: number | null = null;
      for (const entry of state.instances.values()) {
        if (
          entry.cooldownUntilMs > now &&
          (earliest === null || entry.cooldownUntilMs < earliest)
        ) {
          earliest = entry.cooldownUntilMs;
        }
      }
      return earliest;
    },
  );

  const getActiveRunCounts = Effect.fn("ProviderQuotaPoolService.getActiveRunCounts")(function* () {
    const state = yield* Ref.get(stateRef);
    const counts = new Map<ProviderInstanceId, number>();
    for (const [instanceId, entry] of state.instances) {
      if (entry.activeRuns > 0) counts.set(instanceId, entry.activeRuns);
    }
    return counts;
  });

  const recordRunStarted = Effect.fn("ProviderQuotaPoolService.recordRunStarted")(function* (
    instanceId: ProviderInstanceId,
  ) {
    yield* Ref.update(stateRef, (state) => {
      const nextInstances = new Map(state.instances);
      const previous = nextInstances.get(instanceId);
      nextInstances.set(instanceId, {
        cooldownUntilMs: previous?.cooldownUntilMs ?? 0,
        reason: previous?.reason ?? "",
        activeRuns: (previous?.activeRuns ?? 0) + 1,
      });
      return { ...state, instances: nextInstances };
    });
  });

  const recordRunEnded = Effect.fn("ProviderQuotaPoolService.recordRunEnded")(function* (
    instanceId: ProviderInstanceId,
  ) {
    yield* Ref.update(stateRef, (state) => {
      const previous = state.instances.get(instanceId);
      if (previous === undefined) return state;
      const nextInstances = new Map(state.instances);
      nextInstances.set(instanceId, {
        ...previous,
        activeRuns: Math.max(0, previous.activeRuns - 1),
      });
      return { ...state, instances: nextInstances };
    });
  });

  const selectInstanceForDelegation = Effect.fn(
    "ProviderQuotaPoolService.selectInstanceForDelegation",
  )(function* (input: {
    readonly provider: ProviderDriverKind;
    readonly preferredInstanceId?: ProviderInstanceId;
    readonly model?: string;
    readonly projectId?: ProjectId | null;
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly nowMs?: number;
  }) {
    const now = yield* resolveNowMs(input.nowMs);
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    const pool = settings?.providerQuotaPools[input.provider];
    if (pool === undefined || !pool.enabled || pool.instanceIds.length === 0) {
      if (
        settings?.accountRotation.enabled &&
        input.preferredInstanceId !== undefined &&
        input.model !== undefined &&
        input.providers !== undefined &&
        input.providers.length > 0
      ) {
        const state = yield* Ref.get(stateRef);
        const markedIds = new Set(settings.accountRotation.instanceIds);
        if (markedIds.has(input.preferredInstanceId)) {
          const coolingIds = new Set<ProviderInstanceId>();
          for (const [instanceId, entry] of state.instances) {
            if (isEntryInCooldown(entry, now)) coolingIds.add(instanceId);
          }
          const selected = chooseRotatedProviderInstance({
            selection: { instanceId: input.preferredInstanceId, model: input.model },
            environmentId: EnvironmentId.make("local"),
            providers: input.providers,
            ...(input.projectId ? { project: { settings, projectId: input.projectId } } : {}),
            eligibleInstanceIds: markedIds,
            excludedInstanceIds: coolingIds,
            threads: [],
            now,
          });
          if (coolingIds.size > 0) {
            const identities = resolveAccountIdentities(input.providers.map(providerIdentityInput));
            const coolingIdentities = new Set<string>();
            for (const id of coolingIds) {
              coolingIdentities.add(identities.get(id) ?? `instance:${id}`);
            }
            const selectedIdentity = identities.get(selected) ?? `instance:${selected}`;
            if (coolingIds.has(selected) || coolingIdentities.has(selectedIdentity)) {
              return null;
            }
          }
          return selected;
        }
      }
      return input.preferredInstanceId ?? null;
    }

    return yield* Ref.modify(stateRef, (state) => {
      if (
        input.preferredInstanceId !== undefined &&
        !isEntryInCooldown(state.instances.get(input.preferredInstanceId), now)
      ) {
        return [input.preferredInstanceId, state] as const;
      }

      const { selected, nextCursor } = pickBalancedInstance({
        state,
        provider: input.provider,
        instanceIds: pool.instanceIds,
        nowMs: now,
      });
      if (selected === null || nextCursor === null) {
        return [null, state] as const;
      }
      const nextRoundRobin = new Map(state.roundRobinCursor);
      nextRoundRobin.set(input.provider, nextCursor);
      return [selected, { ...state, roundRobinCursor: nextRoundRobin }] as const;
    });
  });

  const hasExecutedSideEffects = Effect.fn("ProviderQuotaPoolService.hasExecutedSideEffects")(
    function* (runId: string, options?: { readonly includeFailed?: boolean }) {
      const statuses = options?.includeFailed
        ? SIDE_EFFECT_ATTEMPTED_ITEM_STATUSES
        : SIDE_EFFECT_ITEM_STATUSES;
      const rows = yield* sql<{ readonly found: number }>`
        SELECT 1 AS found
        FROM orchestration_v2_projection_turn_items
        WHERE run_id = ${runId}
          AND type IN ${sql.in(SIDE_EFFECT_ITEM_TYPES)}
          AND status IN ${sql.in(statuses)}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProviderQuotaPoolError({ operation: "check_side_effects", cause }),
        ),
      );
      return rows.length > 0;
    },
  );

  const selectFailoverInstance = Effect.fn("ProviderQuotaPoolService.selectFailoverInstance")(
    function* (input: {
      readonly provider: ProviderDriverKind;
      readonly failedInstanceId: ProviderInstanceId;
      readonly failedRunId: string;
      readonly resetAtIso?: string | null;
      readonly nowMs?: number;
    }): Effect.fn.Return<QuotaPoolFailoverDecision, ProviderQuotaPoolError> {
      const now = yield* resolveNowMs(input.nowMs);
      const settings = yield* settingsService.getSettings.pipe(
        Effect.mapError(
          (cause) => new ProviderQuotaPoolError({ operation: "read_settings", cause }),
        ),
      );
      const pool = settings.providerQuotaPools[input.provider];

      yield* setCooldown({
        instanceId: input.failedInstanceId,
        resetAtIso: input.resetAtIso,
        nowMs: now,
        fallbackMs: pool?.cooldownFallbackMs ?? DEFAULT_COOLDOWN_FALLBACK_MS,
      });

      const sideEffectsExecuted = yield* hasExecutedSideEffects(input.failedRunId);
      if (sideEffectsExecuted) {
        const state = yield* Ref.get(stateRef);
        const suggestedInstanceId =
          pool !== undefined && pool.enabled && pool.instanceIds.length > 0
            ? pickBalancedInstance({
                state,
                provider: input.provider,
                instanceIds: pool.instanceIds,
                excludeInstanceId: input.failedInstanceId,
                nowMs: now,
              }).selected
            : null;
        return {
          action: "park_for_owner",
          reason: "side_effects_executed",
          suggestedInstanceId,
        };
      }

      if (pool === undefined || !pool.enabled || pool.instanceIds.length === 0) {
        return {
          action: "park_for_owner",
          reason: "pool_disabled",
          suggestedInstanceId: null,
        };
      }

      if (!pool.autoFailoverBeforeSideEffects) {
        const state = yield* Ref.get(stateRef);
        const suggestedInstanceId = pickBalancedInstance({
          state,
          provider: input.provider,
          instanceIds: pool.instanceIds,
          excludeInstanceId: input.failedInstanceId,
          nowMs: now,
        }).selected;
        return {
          action: "park_for_owner",
          reason: "pool_disabled",
          suggestedInstanceId,
        };
      }

      const targetInstanceId = yield* Ref.modify(stateRef, (state) => {
        const { selected, nextCursor } = pickBalancedInstance({
          state,
          provider: input.provider,
          instanceIds: pool.instanceIds,
          excludeInstanceId: input.failedInstanceId,
          nowMs: now,
        });
        if (selected === null || nextCursor === null) {
          return [null, state] as const;
        }
        const nextRoundRobin = new Map(state.roundRobinCursor);
        nextRoundRobin.set(input.provider, nextCursor);
        return [selected, { ...state, roundRobinCursor: nextRoundRobin }] as const;
      });

      if (targetInstanceId === null) {
        return {
          action: "park_for_owner",
          reason: "no_healthy_instance",
          suggestedInstanceId: null,
        };
      }

      return {
        action: "failover",
        targetInstanceId,
      };
    },
  );

  return ProviderQuotaPoolService.of({
    recordUsageLimit,
    isInCooldown,
    getCooldownInstanceIds,
    getNextCooldownExpiryMs,
    getActiveRunCounts,
    recordRunStarted,
    recordRunEnded,
    selectInstanceForDelegation,
    hasExecutedSideEffects,
    selectFailoverInstance,
  });
});

export const layer = Layer.effect(ProviderQuotaPoolService, make);
