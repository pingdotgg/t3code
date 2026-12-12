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
const account = (provider: ServerProvider) => {
  const { profileId, workspaceId, email, endpoint } = provider.auth;
  return JSON.stringify([profileId, workspaceId, email, endpoint]);
};

export const layer = Layer.sync(UsageLimitCooldownStore, () => {
  const limits = new Map<
    string,
    {
      until: number;
      account: string | undefined;
      fingerprint: string | undefined;
      pendingReset: TurnItemId | undefined;
    }
  >();
  return UsageLimitCooldownStore.of({
    record(instanceId, model, resetAt, now, provider, failureId) {
      for (const [id, limit] of limits) {
        if (limit.until <= now) limits.delete(id);
      }
      const reset = resetAt === null ? NaN : Date.parse(resetAt);
      limits.set(key(instanceId, canonicalModel(provider, model)), {
        until: Number.isFinite(reset) ? reset : now + unknownResetMs,
        account: provider && account(provider),
        fingerprint: provider?.usageLimits?.credentialFingerprint,
        pendingReset: Number.isFinite(reset) ? undefined : failureId,
      });
    },
    resolveReset(failureId, resetAt) {
      const reset = Date.parse(resetAt);
      if (!Number.isFinite(reset)) return;
      for (const limit of limits.values()) {
        if (limit.pendingReset !== failureId) continue;
        limit.until = reset;
        limit.pendingReset = undefined;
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
        const fingerprint = provider.usageLimits?.credentialFingerprint;
        if (
          limit.until > now &&
          (limit.account === undefined || limit.account === account(provider)) &&
          (limit.fingerprint === undefined ||
            fingerprint === undefined ||
            limit.fingerprint === fingerprint)
        ) {
          limit.fingerprint ??= fingerprint;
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
