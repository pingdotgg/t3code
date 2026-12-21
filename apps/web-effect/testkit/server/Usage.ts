import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderConsumeResetCreditResult,
  type UsageAccessRequest,
  type UsageSummary,
  WS_METHODS,
} from "@t3tools/contracts";
import { answer } from "@t3tools/client-runtime/testkit/Wire";

import { USAGE_SUMMARY } from "../fixtures/Usage.ts";
import type { ServerContext } from "./Context.ts";

/** What the server's usage scan found; its limits are each provider's `usageLimits` in config. */
export interface UsageOptions {
  /** The scan's buckets and sources; a month of Claude Code and Codex unless set. */
  readonly summary?: UsageSummary;
}

// The built-in drivers whose usage the fake reads; the server has more.
const USAGE_READERS = [
  { driver: ProviderDriverKind.make("claudeAgent"), provider: "claude" },
  { driver: ProviderDriverKind.make("codex"), provider: "codex" },
] as const;

/**
 * Usage as the server reports it: the scan for the asked window, which asks first about every
 * enabled reader instance nobody answered for (each driver's default one included), and reset
 * credits a provider's limits bank, spent one at a time.
 */
export const install = (ctx: ServerContext, options: UsageOptions = {}) => {
  const { host } = ctx;
  const accessRequests = (): Array<UsageAccessRequest> => {
    const instances = host.serverConfig.settings.providerInstances;
    return USAGE_READERS.flatMap(({ driver, provider }) => {
      const entries = Object.entries(instances).filter(
        ([, instance]) => instance.driver === driver,
      );
      const defaultId = defaultInstanceIdForDriver(driver);
      if (!Object.hasOwn(instances, defaultId)) entries.push([defaultId, { driver }]);
      return entries
        .filter(([, instance]) => instance.enabled !== false && instance.usageAccess === undefined)
        .map(([id]) => ({ instanceId: ProviderInstanceId.make(id), driver, provider, paths: [] }));
    });
  };
  const summaries = answer(host, WS_METHODS.serverGetUsageSummary, (input) => ({
    ...(options.summary ?? USAGE_SUMMARY),
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    accessRequests: accessRequests(),
  }));
  const rateRefreshes = answer(
    host,
    WS_METHODS.serverRefreshUsageRates,
    () => (options.summary ?? USAGE_SUMMARY).pricing,
  );
  const resetCredits = answer(
    host,
    WS_METHODS.providerConsumeResetCredit,
    (input): ProviderConsumeResetCreditResult => {
      if ("sourceId" in input) {
        ctx.miss(`a reset credit from usage limit source ${input.sourceId}`);
        return { outcome: "noCredit" };
      }
      let outcome: ProviderConsumeResetCreditResult["outcome"] = "noCredit";
      const providers = host.serverConfig.providers.map((provider) => {
        const limits = provider.usageLimits;
        const left = limits?.resetCredits?.availableCount ?? 0;
        if (provider.instanceId !== input.instanceId || limits === undefined || left === 0) {
          return provider;
        }
        outcome = "reset";
        return {
          ...provider,
          usageLimits: {
            ...limits,
            windows: limits.windows.map((window) => ({ ...window, usedPercent: 0 })),
            resetCredits: { ...limits.resetCredits, availableCount: left - 1 },
          },
        };
      });
      host.serverConfig = { ...host.serverConfig, providers };
      host.pushServerConfig({ version: 1, type: "providerStatuses", payload: { providers } });
      return { outcome };
    },
  );
  return { summaries, rateRefreshes, resetCredits };
};

export type FakeUsage = ReturnType<typeof install>;
