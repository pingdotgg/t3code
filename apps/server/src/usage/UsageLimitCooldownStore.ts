import type { ProviderInstanceId, ServerProvider, TurnItemId } from "@t3tools/contracts";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { exhaustedUsageWindows } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";

export class UsageLimitCooldownStore extends Context.Service<
  UsageLimitCooldownStore,
  {
    readonly record: (
      instanceId: ProviderInstanceId,
      model: string,
      resetAt: string | null,
      now: number,
      provider?: ServerProvider,
      failureId?: TurnItemId,
    ) => void;
    readonly resolveReset: (failureId: TurnItemId, resetAt: string) => void;
    readonly clear: (
      instanceId: ProviderInstanceId,
      model: string,
      provider?: ServerProvider,
    ) => void;
    readonly resetAt: (provider: ServerProvider, model: string, now: number) => string | undefined;
  }
>()("t3/usage/UsageLimitCooldownStore") {}

const unknownResetMs = 15 * 60_000;
const canonicalModel = (provider: ServerProvider | undefined, model: string) =>
  provider ? (resolveSelectableModel(provider.driver, model, provider.models) ?? model) : model;
const key = (instanceId: ProviderInstanceId, model: string) => JSON.stringify([instanceId, model]);
const accountIdentity = (provider?: ServerProvider) => [
  provider?.auth.profileId,
  provider?.auth.workspaceId,
  provider?.auth.email?.trim().toLowerCase(),
  provider?.auth.endpoint,
  provider?.usageLimits?.credentialFingerprint,
];

export const layer = Layer.sync(UsageLimitCooldownStore, () => {
  // Session-scoped corrections can commit before the run's terminal event.
  const earlyResets = new Map<TurnItemId, number>();
  const limits = new Map<
    string,
    {
      confirmedUntil: number;
      estimatedUntil: number;
      identity: ReturnType<typeof accountIdentity>;
      pendingReset: TurnItemId | undefined;
    }
  >();
  const activeLimit = (id: string, provider: ServerProvider | undefined, now: number) => {
    const limit = limits.get(id);
    if (!limit) return undefined;
    // Probes may fill in missing fields or temporarily omit them.
    const current = accountIdentity(provider);
    const changed = current.some(
      (value, index) =>
        value !== undefined &&
        limit.identity[index] !== undefined &&
        value !== limit.identity[index],
    );
    if (changed || Math.max(limit.confirmedUntil, limit.estimatedUntil) <= now) {
      limits.delete(id);
      return undefined;
    }
    limit.identity = current.map((value, index) => value ?? limit.identity[index]);
    return limit;
  };
  return UsageLimitCooldownStore.of({
    record(instanceId, model, resetAt, now, provider, failureId) {
      for (const [id, limit] of limits) {
        if (Math.max(limit.confirmedUntil, limit.estimatedUntil) <= now) limits.delete(id);
      }
      const early = failureId === undefined ? undefined : earlyResets.get(failureId);
      if (failureId !== undefined) earlyResets.delete(failureId);
      const reported = Date.parse(resetAt ?? "");
      const reset = Number.isFinite(reported) ? reported : early;
      const id = key(instanceId, canonicalModel(provider, model));
      const previous = activeLimit(id, provider, now);
      // A concurrent failure can add an estimate without shortening a confirmed window.
      limits.set(id, {
        confirmedUntil: Math.max(previous?.confirmedUntil ?? 0, reset ?? 0),
        estimatedUntil: reset === undefined ? now + unknownResetMs : 0,
        identity: previous?.identity ?? accountIdentity(provider),
        pendingReset: reset === undefined ? failureId : undefined,
      });
    },
    resolveReset(failureId, resetAt) {
      const reset = Date.parse(resetAt);
      if (!Number.isFinite(reset)) return;
      for (const limit of limits.values()) {
        if (limit.pendingReset !== failureId) continue;
        limit.confirmedUntil = Math.max(limit.confirmedUntil, reset);
        limit.estimatedUntil = 0;
        limit.pendingReset = undefined;
        return;
      }
      earlyResets.set(failureId, reset);
      // Some terminal writes are discarded when a run loses ownership.
      if (earlyResets.size > 4096) {
        const oldest = earlyResets.keys().next().value;
        if (oldest !== undefined) earlyResets.delete(oldest);
      }
    },
    clear(instanceId, model, provider) {
      limits.delete(key(instanceId, canonicalModel(provider, model)));
    },
    resetAt(provider, model, now) {
      const slug = canonicalModel(provider, model);
      const id = key(provider.instanceId, slug);
      const limit = activeLimit(id, provider, now);
      let until = limit ? Math.max(limit.confirmedUntil, limit.estimatedUntil) : 0;
      const windows = exhaustedUsageWindows(provider, now, slug);
      for (const window of windows) {
        const reset = Date.parse(window.resetsAt ?? "");
        if (Number.isFinite(reset)) until = Math.max(until, reset);
      }
      // A stale snapshot without a reset must not block delegation indefinitely.
      if (!until && windows.length > 0 && provider.usageLimits) {
        until = Date.parse(provider.usageLimits.checkedAt) + unknownResetMs;
      }
      return until > now ? DateTime.formatIso(DateTime.makeUnsafe(until)) : undefined;
    },
  });
});
