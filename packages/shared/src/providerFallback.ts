import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  ProviderConsumeResetCreditInput,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_PROVIDER_FALLBACK_POLICY,
  resolveProjectProviderInstanceEnabled,
  type ProviderFallbackPolicy,
  type ServerSettings,
} from "@t3tools/contracts/settings";

import { planUsageWindows, windowLimitsModel } from "./usageLimits.ts";

export interface ModelQuotaStatus {
  /** Lowest remaining percentage (0..100) across applicable active windows, or null if unknown. */
  readonly remainingPercent: number | null;
  readonly exhausted: boolean;
  readonly reliable: boolean;
  readonly resetsAt: string | null;
  readonly checkedAt: string | null;
  readonly blockingWindow: ServerProviderUsageWindow | null;
  readonly resetCreditsAvailable: number;
  readonly resetCreditInput: ProviderConsumeResetCreditInput | null;
}

export interface FallbackCandidateEvaluation {
  readonly selection: ModelSelection;
  readonly available: boolean;
  readonly eligible: boolean;
  readonly quota: ModelQuotaStatus | null;
  readonly reason: string | null;
}

export interface FallbackPlanEvaluation {
  readonly shouldSwitch: boolean;
  readonly trigger: "confirmed_limit" | "low_quota" | "none";
  readonly currentQuota: ModelQuotaStatus | null;
  readonly canAutoRedeem: boolean;
  readonly selected: ModelSelection | null;
  readonly candidates: ReadonlyArray<FallbackCandidateEvaluation>;
}

export function selectionIdentityKey(
  selection: Pick<ModelSelection, "instanceId" | "model">,
): string {
  return JSON.stringify([selection.instanceId, selection.model]);
}

export function sameModelTarget(
  left: Pick<ModelSelection, "instanceId" | "model"> | null | undefined,
  right: Pick<ModelSelection, "instanceId" | "model"> | null | undefined,
): boolean {
  return (
    left != null &&
    right != null &&
    left.instanceId === right.instanceId &&
    left.model === right.model
  );
}

export function isDeviceOverrideActive(
  settings: Pick<ServerSettings, "providerFallbackByDevice"> | null | undefined,
  deviceId: string | null | undefined,
): boolean {
  const key = deviceId?.trim();
  if (!key || !settings?.providerFallbackByDevice) return false;
  return Object.hasOwn(settings.providerFallbackByDevice, key);
}

export function effectiveProviderFallbackPolicy(
  settings:
    | Pick<ServerSettings, "providerFallback" | "providerFallbackByDevice">
    | null
    | undefined,
  deviceId?: string | null,
): ProviderFallbackPolicy {
  const key = deviceId?.trim();
  if (
    key &&
    settings?.providerFallbackByDevice &&
    Object.hasOwn(settings.providerFallbackByDevice, key)
  ) {
    return settings.providerFallbackByDevice[key] ?? DEFAULT_PROVIDER_FALLBACK_POLICY;
  }
  return settings?.providerFallback ?? DEFAULT_PROVIDER_FALLBACK_POLICY;
}

function windowAppliesToModel(
  provider: ServerProvider,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  window: ServerProviderUsageWindow,
  model: string,
): boolean {
  if (window.modelIds !== undefined && !window.modelIds.includes(model)) return false;
  if (window.providerIds !== undefined && !window.providerIds.includes(model.split("/")[0] ?? "")) {
    return false;
  }
  switch (provider.driver) {
    case "claudeAgent": {
      const hasPlanWindows = windows.some(({ id }) => id === "five_hour" || id === "seven_day");
      if (hasPlanWindows && window.id === "monthly_spend") return false;
      return windowLimitsModel(window, model);
    }
    case "cursor": {
      const hasSplit =
        windows.some(({ id }) => id === "apiPercentUsed") &&
        windows.some(({ id }) => id === "autoPercentUsed");
      if (!hasSplit) return window.id === "totalPercentUsed";
      if (/^(auto|default|grok|composer)/.test(model)) {
        return window.id === "autoPercentUsed" || window.id === "apiPercentUsed";
      }
      return window.id === "apiPercentUsed";
    }
    case "antigravity": {
      const slug = provider.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
      const family = slug.match(/^(gemini|claude|gpt)-/)?.[1];
      const pool = window.id.match(/^(gemini|3p)-/)?.[1];
      return (
        pool === undefined || family === undefined || (pool === "gemini") === (family === "gemini")
      );
    }
    case "opencode":
      return !window.id.startsWith("go_") || model.startsWith("opencode-go/");
    default:
      return true;
  }
}

function activeNonOverageWindows(
  provider: ServerProvider,
  model: string,
  now: number,
  usageLimitSources?: UsageLimitSourceSnapshots,
): {
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  readonly checkedAt: string | null;
  readonly reliable: boolean;
} {
  const limits = provider.usageLimits;
  const directReliable = limits !== undefined && limits.unavailable === undefined;
  const directWindows = directReliable
    ? planUsageWindows(provider.driver, limits.windows).filter(
        (window) =>
          window.overageAllowed !== true &&
          windowAppliesToModel(provider, limits.windows, window, model) &&
          (!window.resetsAt ||
            !Number.isFinite(Date.parse(window.resetsAt)) ||
            Date.parse(window.resetsAt) > now),
      )
    : [];

  if (directWindows.length > 0) {
    return {
      windows: directWindows,
      checkedAt: limits?.checkedAt ?? null,
      reliable: true,
    };
  }

  // Check matching HTTP quota sources linked to this provider instance.
  if (usageLimitSources) {
    for (const source of usageLimitSources) {
      if (source.error || !source.quotaAccounts) continue;
      const matched = source.quotaAccounts.find(
        (account) => account.providerInstanceId === provider.instanceId,
      );
      if (!matched || matched.windows.length === 0) continue;
      const active = matched.windows.filter(
        (window) =>
          !window.resetsAt ||
          !Number.isFinite(Date.parse(window.resetsAt)) ||
          Date.parse(window.resetsAt) > now,
      );
      if (active.length > 0) {
        return {
          windows: active,
          checkedAt: source.checkedAt,
          reliable: true,
        };
      }
    }
  }

  return {
    windows: [],
    checkedAt: limits?.checkedAt ?? null,
    reliable: false,
  };
}

function remainingOfWindow(window: Pick<ServerProviderUsageWindow, "usedPercent">): number {
  return Math.max(0, Math.min(100, 100 - window.usedPercent));
}

function pickResetCreditInput(
  provider: ServerProvider,
  model: string,
): {
  readonly available: number;
  readonly input: ProviderConsumeResetCreditInput | null;
} {
  const credits = provider.usageLimits?.resetCredits;
  if (!credits || credits.availableCount <= 0) {
    return { available: 0, input: null };
  }
  const options = credits.options?.filter((option) => option.availableCount > 0) ?? [];
  if (options.length > 0) {
    // Prefer a general credit or one matching the model name when multiple options exist.
    const modelLower = model.toLowerCase();
    const matched =
      options.find((option) => modelLower.includes(option.creditId.toLowerCase())) ??
      options.find((option) => /weekly|general|standard|all/i.test(option.label)) ??
      options[0];
    return {
      available: credits.availableCount,
      input: matched
        ? { instanceId: provider.instanceId, creditId: matched.creditId }
        : { instanceId: provider.instanceId },
    };
  }
  return {
    available: credits.availableCount,
    input: {
      instanceId: provider.instanceId,
      ...(credits.nextCreditId ? { creditId: credits.nextCreditId } : {}),
    },
  };
}

export function modelQuotaStatus(
  provider: ServerProvider | undefined,
  model: string,
  now: number,
  usageLimitSources?: UsageLimitSourceSnapshots | undefined,
): ModelQuotaStatus {
  if (!provider) {
    return {
      remainingPercent: null,
      exhausted: false,
      reliable: false,
      resetsAt: null,
      checkedAt: null,
      blockingWindow: null,
      resetCreditsAvailable: 0,
      resetCreditInput: null,
    };
  }
  const { windows, checkedAt, reliable } = activeNonOverageWindows(
    provider,
    model,
    now,
    usageLimitSources,
  );
  const credits = pickResetCreditInput(provider, model);
  if (!reliable || windows.length === 0) {
    return {
      remainingPercent: null,
      exhausted: false,
      reliable: false,
      resetsAt: null,
      checkedAt,
      blockingWindow: null,
      resetCreditsAvailable: credits.available,
      resetCreditInput: credits.input,
    };
  }

  // Cursor auto/default/grok/composer can fall back between auto and api pools: both must be low.
  if (
    provider.driver === "cursor" &&
    /^(auto|default|grok|composer)/.test(model) &&
    windows.some(({ id }) => id === "autoPercentUsed") &&
    windows.some(({ id }) => id === "apiPercentUsed")
  ) {
    const sorted = [...windows].sort((a, b) => remainingOfWindow(b) - remainingOfWindow(a));
    const best = sorted[0]!;
    const remaining = remainingOfWindow(best);
    return {
      remainingPercent: remaining,
      exhausted: remaining <= 0,
      reliable: true,
      resetsAt: best.resetsAt ?? null,
      checkedAt,
      blockingWindow: best,
      resetCreditsAvailable: credits.available,
      resetCreditInput: credits.input,
    };
  }

  // Otherwise the tightest active window governs remaining headroom.
  let tightest = windows[0]!;
  let minRemaining = remainingOfWindow(tightest);
  for (let i = 1; i < windows.length; i += 1) {
    const candidate = windows[i]!;
    const rem = remainingOfWindow(candidate);
    if (rem < minRemaining) {
      minRemaining = rem;
      tightest = candidate;
    }
  }
  return {
    remainingPercent: minRemaining,
    exhausted: minRemaining <= 0,
    reliable: true,
    resetsAt: tightest.resetsAt ?? null,
    checkedAt,
    blockingWindow: tightest,
    resetCreditsAvailable: credits.available,
    resetCreditInput: credits.input,
  };
}

/**
 * True when a provider has a fresh quota reading (newer than the failed run) showing it is
 * no longer exhausted and meets the minimum remaining threshold.
 */
export function hasFreshQuotaRecovery(
  quota: ModelQuotaStatus,
  sinceIso: string | null | undefined,
  minRemainingPercent: number,
): boolean {
  if (!quota.reliable || quota.exhausted || quota.remainingPercent === null || !quota.checkedAt) {
    return false;
  }
  if (sinceIso) {
    const sinceMs = Date.parse(sinceIso);
    const checkedMs = Date.parse(quota.checkedAt);
    if (!Number.isFinite(sinceMs) || !Number.isFinite(checkedMs) || checkedMs <= sinceMs) {
      return false;
    }
  }
  return quota.remainingPercent >= Math.max(1, minRemainingPercent);
}

export function shouldSwitchForQuota(
  quota: ModelQuotaStatus | null,
  policy: ProviderFallbackPolicy,
  confirmedLimit: boolean,
): "confirmed_limit" | "low_quota" | "none" {
  if (confirmedLimit) return "confirmed_limit";
  if (!policy.enabled) return "none";
  if (quota?.exhausted) return "confirmed_limit";
  if (
    quota?.reliable &&
    quota.remainingPercent !== null &&
    policy.switchBelowPercent > 0 &&
    quota.remainingPercent < policy.switchBelowPercent
  ) {
    return "low_quota";
  }
  return "none";
}

export function isCandidateQuotaEligible(
  quota: ModelQuotaStatus,
  policy: ProviderFallbackPolicy,
): { readonly eligible: boolean; readonly reason: string | null } {
  if (quota.exhausted) {
    return { eligible: false, reason: "Usage limit reached" };
  }
  if (quota.reliable && quota.remainingPercent !== null) {
    if (quota.remainingPercent < policy.minimumTargetPercent) {
      return {
        eligible: false,
        reason: `${Math.round(quota.remainingPercent)}% remaining (below ${policy.minimumTargetPercent}% minimum)`,
      };
    }
  }
  return { eligible: true, reason: null };
}

export function providerUnavailableReason(
  provider: ServerProvider | undefined,
  settings?: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId?: ProjectId | null,
): string | null {
  if (!provider) return "Provider not configured";
  if (!provider.enabled) return "Provider disabled";
  if (!provider.installed) return "Provider not installed";
  if (provider.auth.status === "unauthenticated") return "Not signed in";
  if (!isProviderAvailable(provider)) return provider.unavailableReason ?? "Provider unavailable";
  if (
    settings &&
    !resolveProjectProviderInstanceEnabled(settings, projectId ?? null, provider.instanceId)
  ) {
    return "Disabled for this project";
  }
  return null;
}

export function evaluateFallbackPlan(input: {
  readonly policy: ProviderFallbackPolicy;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
  readonly currentSelection: ModelSelection | null;
  readonly now: number;
  readonly settings?:
    | Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">
    | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly confirmedLimit?: boolean | undefined;
  readonly excludeSelections?:
    | ReadonlyArray<Pick<ModelSelection, "instanceId" | "model">>
    | undefined;
  /** When true, evaluate candidates even if current quota is healthy (e.g. manual takeover). */
  readonly forceSwitch?: boolean | undefined;
}): FallbackPlanEvaluation {
  const providersById = new Map(input.providers.map((provider) => [provider.instanceId, provider]));
  const currentProvider = input.currentSelection
    ? providersById.get(input.currentSelection.instanceId)
    : undefined;
  const currentQuota = input.currentSelection
    ? modelQuotaStatus(
        currentProvider,
        input.currentSelection.model,
        input.now,
        input.usageLimitSources,
      )
    : null;
  const trigger = shouldSwitchForQuota(currentQuota, input.policy, input.confirmedLimit === true);
  const shouldSwitch = input.forceSwitch === true || trigger !== "none";
  const canAutoRedeem =
    input.policy.autoRedeem &&
    (currentQuota?.resetCreditsAvailable ?? 0) > 0 &&
    currentQuota?.resetCreditInput !== null;

  const excludedKeys = new Set(
    (input.excludeSelections ?? []).map((entry) => selectionIdentityKey(entry)),
  );
  if (input.currentSelection) {
    excludedKeys.add(selectionIdentityKey(input.currentSelection));
  }

  let selected: ModelSelection | null = null;
  const candidates: Array<FallbackCandidateEvaluation> = [];

  for (const selection of input.policy.order) {
    const provider = providersById.get(selection.instanceId);
    const unavailable = providerUnavailableReason(provider, input.settings, input.projectId);
    if (unavailable !== null) {
      candidates.push({
        selection,
        available: false,
        eligible: false,
        quota: null,
        reason: unavailable,
      });
      continue;
    }
    const quota = modelQuotaStatus(provider, selection.model, input.now, input.usageLimitSources);
    const isExcluded = excludedKeys.has(selectionIdentityKey(selection));
    if (isExcluded) {
      candidates.push({
        selection,
        available: true,
        eligible: false,
        quota,
        reason: sameModelTarget(selection, input.currentSelection)
          ? "Current model"
          : "Already attempted",
      });
      continue;
    }
    const check = isCandidateQuotaEligible(quota, input.policy);
    if (check.eligible && selected === null) {
      selected = selection;
    }
    candidates.push({
      selection,
      available: true,
      eligible: check.eligible,
      quota,
      reason: check.reason,
    });
  }

  return {
    shouldSwitch,
    trigger,
    currentQuota,
    canAutoRedeem,
    selected: shouldSwitch ? selected : null,
    candidates,
  };
}
