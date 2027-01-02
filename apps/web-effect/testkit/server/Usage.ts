import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ProviderConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
} from "@t3tools/contracts/providerUsageLimits";
import { type UsageAccessRequest, type UsageSummary } from "@t3tools/contracts/usage";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer, type WsPayload } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";

import { USAGE_SUMMARY } from "../fixtures/Usage.ts";
import type { ServerContext } from "./Context.ts";

/** One summary read as the client asks it: provisional, plain, or waiting for slow sources. */
export type UsageSummaryRead = WsPayload<typeof WS_METHODS.serverGetUsageSummary>;
import { usageInstanceEntries } from "@t3tools/shared/usageLimits";

/** What the server's usage scan found; its limits are each provider's `usageLimits` in config. */
export interface UsageOptions {
  /** The scan's buckets and sources; a month of Claude Code and Codex unless set. */
  readonly summary?: UsageSummary;
  /** Answers each summary read in its place, for a story whose scan changes between reads. */
  readonly readSummary?: (input: UsageSummaryRead) => Effect.Effect<UsageSummary>;
  /** Spending a reset credit answers only once this completes, for a story that reads it in flight. */
  readonly resetCreditHeld?: Effect.Effect<void>;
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
    // Both built-in readers have a default instance, as their drivers' metadata says.
    return USAGE_READERS.flatMap(({ driver, provider }) =>
      usageInstanceEntries(driver, true, instances, "unasked").map(([id]) => ({
        instanceId: ProviderInstanceId.make(id),
        driver,
        provider,
        paths: [],
      })),
    );
  };
  const summaries = answer(host, WS_METHODS.serverGetUsageSummary, (input) =>
    Effect.map(
      options.readSummary?.(input) ?? Effect.succeed(options.summary ?? USAGE_SUMMARY),
      (summary) => ({
        ...summary,
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        accessRequests: accessRequests(),
      }),
    ),
  );
  const rateRefreshes = answer(
    host,
    WS_METHODS.serverRefreshUsageRates,
    () => (options.summary ?? USAGE_SUMMARY).pricing,
  );
  const resetCredits = answer(host, WS_METHODS.providerConsumeResetCredit, (input) => {
    const result = Effect.sync(() => spend(input));
    return options.resetCreditHeld === undefined
      ? result
      : Effect.andThen(options.resetCreditHeld, result);
  });
  function spend(input: ProviderConsumeResetCreditInput): ProviderConsumeResetCreditResult {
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
  }
  return { summaries, rateRefreshes, resetCredits };
};

export type FakeUsage = ReturnType<typeof install>;
