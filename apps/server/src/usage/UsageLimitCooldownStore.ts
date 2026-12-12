import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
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
    ) => void;
    readonly clear: (instanceId: ProviderInstanceId, model: string) => void;
    readonly resetAt: (provider: ServerProvider, model: string, now: number) => string | undefined;
  }
>()("t3/usage/UsageLimitCooldownStore") {}

const unknownResetMs = 15 * 60_000;
const key = (instanceId: ProviderInstanceId, model: string) => JSON.stringify([instanceId, model]);
const account = (provider: ServerProvider) => {
  const { profileId, workspaceId, email, endpoint } = provider.auth;
  return JSON.stringify([profileId, workspaceId, email, endpoint]);
};

export const layer = Layer.sync(UsageLimitCooldownStore, () => {
  const limits = new Map<string, { until: number; account: string | undefined }>();
  return UsageLimitCooldownStore.of({
    record(instanceId, model, resetAt, now, provider) {
      for (const [id, limit] of limits) {
        if (limit.until <= now) limits.delete(id);
      }
      const reset = resetAt === null ? NaN : Date.parse(resetAt);
      limits.set(key(instanceId, model), {
        until: Number.isFinite(reset) ? reset : now + unknownResetMs,
        account: provider && account(provider),
      });
    },
    clear(instanceId, model) {
      limits.delete(key(instanceId, model));
    },
    resetAt(provider, model, now) {
      const window = exhaustedUsageWindow(provider, now, model);
      if (window?.resetsAt) return window.resetsAt;
      const id = key(provider.instanceId, model);
      const limit = limits.get(id);
      if (limit !== undefined) {
        if (
          limit.until > now &&
          (limit.account === undefined || limit.account === account(provider))
        ) {
          return DateTime.formatIso(DateTime.makeUnsafe(limit.until));
        }
        limits.delete(id);
      }
      // A stale snapshot without a reset must not block delegation indefinitely.
      if (!window || !provider.usageLimits) return undefined;
      const retryAt = Date.parse(provider.usageLimits.checkedAt) + unknownResetMs;
      return retryAt > now ? DateTime.formatIso(DateTime.makeUnsafe(retryAt)) : undefined;
    },
  });
});
