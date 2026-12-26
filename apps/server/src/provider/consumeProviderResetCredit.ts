import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type {
  ProviderConsumeResetCreditInput,
  ProviderConsumeResetCreditResult,
  ServerProviderUsageLimits,
  UsageLimitSourceError,
} from "@t3tools/contracts/providerUsageLimits";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";

export interface ConsumeProviderResetCreditResponse extends ProviderConsumeResetCreditResult {
  readonly refreshedLimits?: ServerProviderUsageLimits;
}

/**
 * Redeems one offered reset credit on a local provider instance or usage limit hub source,
 * and refreshes local provider usage limits after a `reset` outcome.
 */
export const consumeProviderResetCredit = Effect.fn("provider.consumeProviderResetCredit")(
  function* (
    input: ProviderConsumeResetCreditInput,
  ): Effect.fn.Return<
    ConsumeProviderResetCreditResponse,
    ProviderSetupError | UsageLimitSourceError,
    ProviderInstanceRegistry.ProviderInstanceRegistry | ProviderRegistry.ProviderRegistry
  > {
    if ("sourceId" in input) {
      const usageLimitSourcesOption = yield* Effect.serviceOption(
        UsageLimitSources.UsageLimitSources,
      );
      if (Option.isNone(usageLimitSourcesOption)) {
        return yield* new ProviderSetupError({
          instanceId: "usage-limit-source" as ProviderInstanceId,
          operation: "consume-reset-credit",
          detail: "Usage limit sources are unavailable on this server.",
        });
      }
      return yield* usageLimitSourcesOption.value.consumeResetCredit(input);
    }

    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const instance = yield* providerInstances.getInstance(input.instanceId);
    if (instance === undefined || !instance.enabled) {
      return yield* new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "consume-reset-credit",
        detail: instance ? "This provider is disabled." : "Provider instance not found.",
      });
    }
    if (instance.consumeResetCredit === undefined) {
      return yield* new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "consume-reset-credit",
        detail: "This provider does not bank reset credits.",
      });
    }
    const outcome = yield* instance.consumeResetCredit(input.creditId).pipe(
      Effect.mapError(
        (error) =>
          new ProviderSetupError({
            instanceId: input.instanceId,
            operation: "consume-reset-credit",
            detail: error.detail,
            cause: error,
          }),
      ),
    );
    const refreshed =
      outcome === "reset"
        ? yield* providerRegistry
            .refreshInstance(input.instanceId)
            .pipe(Effect.orElseSucceed(() => [] as const))
        : yield* providerRegistry.getProviders;
    const provider = refreshed.find((entry) => entry.instanceId === input.instanceId);
    return {
      outcome,
      ...(provider?.usageLimits ? { refreshedLimits: provider.usageLimits } : {}),
    };
  },
);
