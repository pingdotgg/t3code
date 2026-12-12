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
      until: number;
      identity: ReturnType<typeof accountIdentity>;
      pendingReset: TurnItemId | undefined;
    }
  >();
  return UsageLimitCooldownStore.of({
    record(instanceId, model, resetAt, now, provider, failureId) {
      for (const [id, limit] of limits) {
        if (limit.until <= now) limits.delete(id);
      }
      const early = failureId === undefined ? undefined : earlyResets.get(failureId);
      if (failureId !== undefined) earlyResets.delete(failureId);
      const reported = Date.parse(resetAt ?? "");
      const reset = Number.isFinite(reported) ? reported : early;
      limits.set(key(instanceId, canonicalModel(provider, model)), {
        until: reset ?? now + unknownResetMs,
        identity: accountIdentity(provider),
        pendingReset: reset === undefined ? failureId : undefined,
      });
    },
    resolveReset(failureId, resetAt) {
      const reset = Date.parse(resetAt);
      if (!Number.isFinite(reset)) return;
      for (const limit of limits.values()) {
        if (limit.pendingReset !== failureId) continue;
        limit.until = reset;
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
      const limit = limits.get(id);
      let until = 0;
      if (limit !== undefined) {
        // Probes may fill in missing fields or temporarily omit them.
        const current = accountIdentity(provider);
        const changed = current.some(
          (value, index) =>
            value !== undefined &&
            limit.identity[index] !== undefined &&
            value !== limit.identity[index],
        );
        if (limit.until > now && !changed) {
          limit.identity = current.map((value, index) => value ?? limit.identity[index]);
          until = limit.until;
        } else {
          limits.delete(id);
        }
      }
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
