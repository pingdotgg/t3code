import {
  isProviderAvailable,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { exhaustedUsageWindow, hubRoutes } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";

export interface UsageLimitClearanceContext {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly usageLimitSources?: ReadonlyArray<UsageLimitSourceSnapshot>;
}

/** A reading taken after the failure that covers the model and shows it unblocked. */
function clearedReadingAt(
  driver: ProviderDriverKind,
  limits: ServerProviderUsageLimits | undefined,
  model: string,
  failedAtMs: number,
): string | null {
  if (!limits || limits.unavailable) return null;
  const checkedMs = Date.parse(limits.checkedAt);
  if (!Number.isFinite(checkedMs) || checkedMs <= failedAtMs) return null;
  const windows =
    driver === "claudeAgent"
      ? limits.windows.filter((window) => windowLimitsModel(window, model))
      : limits.windows;
  const blocked = (reading: ServerProviderUsageLimits) =>
    exhaustedUsageWindow({ driver, usageLimits: reading }, checkedMs, model) !== undefined;
  // A reading proves capacity only if its windows could show the model blocked and do not.
  const couldBlock = blocked({
    ...limits,
    windows: windows.map(({ resetsAt: _resetsAt, ...window }) => ({ ...window, usedPercent: 100 })),
  });
  if (!couldBlock) return null;
  // Untouched windows carried forward by partial updates are not fresh evidence of clearance,
  // and an exhausted reading (even with a past or inherited resetsAt) never proves capacity returned.
  const conservativeWindows = windows.map(({ resetsAt: _resetsAt, ...window }) => {
    const windowCheckedMs = Date.parse(window.checkedAt ?? limits.checkedAt);
    return Number.isFinite(windowCheckedMs) && windowCheckedMs > failedAtMs
      ? window
      : { ...window, usedPercent: 100 };
  });
  return !blocked({ ...limits, windows: conservativeWindows }) ? limits.checkedAt : null;
}

export function findClearedUsageAt(
  target: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly modelSelection: Pick<ModelSelection, "model">;
  },
  clearance: UsageLimitClearanceContext,
  failedAtMs: number,
): string | null {
  const provider = clearance.providers.find(
    (candidate) => candidate.instanceId === target.providerInstanceId,
  );
  if (!provider || !provider.enabled || !provider.installed || !isProviderAvailable(provider)) {
    return null;
  }
  const model = target.modelSelection.model;
  const sources = clearance.usageLimitSources ?? [];
  const endpoint = provider.auth.endpoint;
  if (endpoint !== undefined) {
    const hubSources = sources.filter(
      (source) => source.kind === "cliproxy" && source.origin === endpoint,
    );
    if (hubSources.length > 0) {
      const routes = hubRoutes(hubSources, provider.driver, model);
      // Reconcile duplicate readings for the same account across multiple hub sources before
      // evaluating clearance; on an equal-timestamp tie, require every tied reading to agree.
      const latestByAccount = new Map<
        string,
        {
          readonly checkedMs: number;
          readonly entries: Array<UsageLimitSourceSnapshot["accounts"][number]>;
        }
      >();
      for (const account of hubSources.flatMap((source) => source.accounts)) {
        const key = `${account.driver}:${account.id}`;
        const parsed = Date.parse(account.usageLimits.checkedAt);
        const checkedMs = Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
        const existing = latestByAccount.get(key);
        if (existing === undefined || checkedMs > existing.checkedMs) {
          latestByAccount.set(key, { checkedMs, entries: [account] });
        } else if (checkedMs === existing.checkedMs) {
          existing.entries.push(account);
        }
      }
      let freshest: string | null = null;
      for (const { entries } of latestByAccount.values()) {
        let accountClearedAt: string | null = null;
        for (const account of entries) {
          const clearedAt = routes(account)
            ? clearedReadingAt(account.driver, account.usageLimits, model, failedAtMs)
            : null;
          if (clearedAt === null) {
            accountClearedAt = null;
            break;
          }
          accountClearedAt = clearedAt;
        }
        if (
          accountClearedAt !== null &&
          (freshest === null || Date.parse(accountClearedAt) > Date.parse(freshest))
        ) {
          freshest = accountClearedAt;
        }
      }
      return freshest;
    }
  }
  return clearedReadingAt(provider.driver, provider.usageLimits, model, failedAtMs);
}

/** Revalidates cached provider/hub clearance inside the orchestrator's thread lock (no network I/O). */
export class UsageLimitClearance extends Context.Reference<{
  readonly isCleared: (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly model: string;
    readonly failedAtMs: number;
  }) => Effect.Effect<boolean>;
}>("t3/orchestration-v2/UsageLimitClearance", {
  defaultValue: () => ({ isCleared: () => Effect.succeed(true) }),
}) {}

export const layer = Layer.effect(
  UsageLimitClearance,
  Effect.gen(function* () {
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
    return {
      isCleared: Effect.fn("UsageLimitClearance.isCleared")(function* ({
        providerInstanceId,
        model,
        failedAtMs,
      }) {
        const [currentProviders, currentSources] = yield* Effect.all([
          providers.getProviders,
          usageLimitSources.current,
        ]);
        return (
          findClearedUsageAt(
            { providerInstanceId, modelSelection: { model } },
            { providers: currentProviders, usageLimitSources: currentSources },
            failedAtMs,
          ) !== null
        );
      }),
    };
  }),
);
