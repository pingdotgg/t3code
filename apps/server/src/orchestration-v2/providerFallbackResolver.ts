import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderConsumeResetCreditOutcome } from "@t3tools/contracts/providerUsageLimits";
import {
  effectiveProviderFallbackPolicy,
  evaluateFallbackPlan,
  modelQuotaStatus,
} from "@t3tools/shared/providerFallback";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { consumeProviderResetCredit } from "../provider/consumeProviderResetCredit.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";

export type ProviderFallbackResolution =
  | { readonly action: "none"; readonly reason: string }
  | {
      readonly action: "redeemed";
      readonly selection: ModelSelection;
      readonly resetCreditOutcome: ProviderConsumeResetCreditOutcome;
    }
  | {
      readonly action: "switch";
      readonly selection: ModelSelection;
      readonly trigger: "confirmed_limit" | "low_quota";
      readonly currentRemainingPercent: number | null;
    };

export const resolveProviderFallback = Effect.fn("orchestrationV2.resolveProviderFallback")(
  function* (input: {
    readonly currentSelection: ModelSelection;
    readonly projectId?: ProjectId | null;
    readonly deviceId?: string | null;
    readonly confirmedLimit: boolean;
    readonly excludeSelections?: ReadonlyArray<Pick<ModelSelection, "instanceId" | "model">>;
    readonly allowAutoRedeem?: boolean;
    readonly forceSwitch?: boolean;
    /** When true, refuse fallback if the effective policy is disabled (used for explicit device/service opt-out). */
    readonly requireEnabled?: boolean;
  }): Effect.fn.Return<
    ProviderFallbackResolution,
    never,
    | ServerSettings.ServerSettingsService
    | ProviderRegistry.ProviderRegistry
    | ProviderInstanceRegistry.ProviderInstanceRegistry
  > {
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const usageLimitSourcesOption = yield* Effect.serviceOption(
      UsageLimitSources.UsageLimitSources,
    );
    const readUsageLimitSources = () =>
      Option.isNone(usageLimitSourcesOption)
        ? Effect.undefined
        : usageLimitSourcesOption.value.current.pipe(Effect.orElseSucceed(() => undefined));

    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const policy = effectiveProviderFallbackPolicy(settings, input.deviceId);
    if (input.requireEnabled && !policy.enabled) {
      return {
        action: "none",
        reason: "Provider fallback is disabled for this device or service.",
      };
    }

    const providers = yield* providerRegistry.getProviders;
    const sources = yield* readUsageLimitSources();
    const now = DateTime.toEpochMillis(yield* DateTime.now);

    const initialPlan = evaluateFallbackPlan({
      policy,
      providers,
      usageLimitSources: sources,
      currentSelection: input.currentSelection,
      now,
      settings,
      projectId: input.projectId ?? null,
      confirmedLimit: input.confirmedLimit,
      excludeSelections: input.excludeSelections,
      forceSwitch: input.forceSwitch,
    });

    if (!initialPlan.shouldSwitch) {
      return {
        action: "none",
        reason: "Current provider still has sufficient remaining quota.",
      };
    }

    // Automatic reset credit redemption runs only when fallback policy is enabled and autoRedeem is on.
    if (
      policy.enabled &&
      input.allowAutoRedeem !== false &&
      initialPlan.canAutoRedeem &&
      initialPlan.currentQuota?.resetCreditInput
    ) {
      const creditResult = yield* consumeProviderResetCredit(
        initialPlan.currentQuota.resetCreditInput,
      ).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("orchestrationV2.resolveProviderFallback.autoRedeemFailed", {
            instanceId: input.currentSelection.instanceId,
            cause,
          }),
        ),
        Effect.option,
      );
      if (Option.isSome(creditResult) && creditResult.value.outcome === "reset") {
        const refreshedProviders = yield* providerRegistry.getProviders;
        const refreshedSources = yield* readUsageLimitSources();
        const refreshedProvider = refreshedProviders.find(
          (entry) => entry.instanceId === input.currentSelection.instanceId,
        );
        const refreshedNow = DateTime.toEpochMillis(yield* DateTime.now);
        const refreshedQuota = modelQuotaStatus(
          refreshedProvider,
          input.currentSelection.model,
          refreshedNow,
          refreshedSources,
        );
        const recovered =
          !refreshedQuota.exhausted &&
          (refreshedQuota.remainingPercent === null ||
            refreshedQuota.remainingPercent >= policy.minimumTargetPercent);
        if (recovered) {
          return {
            action: "redeemed",
            selection: input.currentSelection,
            resetCreditOutcome: "reset",
          };
        }
      }
    }

    const latestProviders = yield* providerRegistry.getProviders;
    const latestSources = yield* readUsageLimitSources();
    const latestNow = DateTime.toEpochMillis(yield* DateTime.now);
    const finalPlan = evaluateFallbackPlan({
      policy,
      providers: latestProviders,
      usageLimitSources: latestSources,
      currentSelection: input.currentSelection,
      now: latestNow,
      settings,
      projectId: input.projectId ?? null,
      confirmedLimit: input.confirmedLimit,
      excludeSelections: input.excludeSelections,
      forceSwitch: input.forceSwitch,
    });

    if (!finalPlan.selected) {
      return {
        action: "none",
        reason:
          policy.order.length === 0
            ? "No fallback providers configured in the priority list."
            : "No configured fallback provider currently meets the minimum remaining quota.",
      };
    }

    return {
      action: "switch",
      selection: finalPlan.selected,
      trigger: finalPlan.trigger === "none" ? "confirmed_limit" : finalPlan.trigger,
      currentRemainingPercent: finalPlan.currentQuota?.remainingPercent ?? null,
    };
  },
);
