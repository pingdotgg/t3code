import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
  resolveProviderInstanceInitials,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { formatModelSelectionEffort } from "@t3tools/client-runtime/state/thread-execution";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  DEFAULT_PROVIDER_FALLBACK_POLICY,
  type ProviderFallbackPolicy,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { formatModelSlugName } from "@t3tools/shared/model";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";

import { findSelectedModel } from "../../lib/modelOptions";

export const MAX_PROVIDER_FALLBACK_MODELS = 32;

export function resolveEffectiveProviderFallback(
  settings:
    | Pick<ServerSettings, "providerFallback" | "providerFallbackByDevice">
    | null
    | undefined,
  deviceKey: string | null,
) {
  const sharedPolicy: ProviderFallbackPolicy =
    settings?.providerFallback ?? DEFAULT_PROVIDER_FALLBACK_POLICY;
  const byDevice = settings?.providerFallbackByDevice ?? {};
  const deviceOverride = deviceKey !== null ? (byDevice[deviceKey] ?? null) : null;
  return {
    sharedPolicy,
    deviceOverride,
    hasDeviceOverride: deviceOverride !== null,
    effectivePolicy: deviceOverride ?? sharedPolicy,
    settingsArg: {
      providerFallback: sharedPolicy,
      providerFallbackByDevice: byDevice,
    },
  };
}

export interface FallbackModelDisplay {
  readonly modelLabel: string;
  readonly providerLabel: string;
  readonly effortLabel: string | null;
  readonly driver: string | null;
  readonly iconUrl: string | undefined;
  readonly accentColor: string | undefined;
  readonly showBadge: boolean;
  readonly initials: string;
  readonly unavailable: boolean;
}

export function resolveFallbackModelDisplay(
  selection: ModelSelection,
  config: ServerConfig | null | undefined,
): FallbackModelDisplay {
  const providers = (config?.providers ?? []).map((provider) => ({
    ...provider,
    driverKind: provider.driver,
    accentColor: normalizeProviderAccentColor(provider.accentColor),
  }));
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const model = findSelectedModel(provider, selection.model);
  const providerLabel = provider
    ? resolveProviderInstanceDisplayName(provider)
    : config?.settings?.providerInstances[selection.instanceId]?.displayName?.trim() ||
      selection.instanceId;
  const modelLabel = model?.name ?? formatModelSlugName(selection.model);
  const effortLabel = formatModelSelectionEffort(selection, provider?.models);
  const unavailable =
    provider === undefined ||
    !provider.enabled ||
    !provider.installed ||
    provider.auth.status === "unauthenticated" ||
    (provider.driver === "antigravity" && provider.availability === "unavailable");

  const initialsEntries = providers.map((entry) => ({
    ...entry,
    displayName: resolveProviderInstanceDisplayName(entry),
  }));
  const providerInitialsEntry = provider ? { ...provider, displayName: providerLabel } : undefined;

  return {
    modelLabel,
    providerLabel,
    effortLabel,
    driver:
      provider?.driver ?? config?.settings?.providerInstances[selection.instanceId]?.driver ?? null,
    iconUrl: provider?.iconUrl,
    accentColor: provider?.accentColor,
    showBadge: provider !== undefined && shouldShowInstanceBadge(provider, providers),
    initials:
      providerInitialsEntry !== undefined
        ? resolveProviderInstanceInitials(providerInitialsEntry, initialsEntries)
        : providerLabel.slice(0, 2).toUpperCase(),
    unavailable,
  };
}

/**
 * Returns the continuable run ID only for an interrupted or usage-limited T3 subagent thread.
 * Provider-native children and main threads return null so no pretend takeover action is shown.
 */
export function continuableT3SubagentRunId(
  shell:
    | Pick<
        OrchestrationV2ThreadShell,
        | "lineage"
        | "creationSource"
        | "delegatedFrom"
        | "latestRunId"
        | "activeRunId"
        | "activityRunStatus"
        | "status"
        | "lastErrorClass"
        | "lastErrorCode"
        | "pendingRuntimeRequest"
        | "archivedAt"
      >
    | null
    | undefined,
): RunId | null {
  if (!shell) return null;
  if (!isDelegatedAppThread(shell) || isProviderNativeSubagentThread(shell)) return null;
  if (shell.archivedAt !== null) return null;
  if (shell.activeRunId !== null || shell.activityRunStatus != null) return null;
  if (shell.pendingRuntimeRequest !== null) return null;
  if (shell.latestRunId === null) return null;
  const isInterrupted = shell.status === "interrupted";
  const isUsageLimited =
    shell.status === "failed" &&
    (shell.lastErrorClass === "usage_limit" ||
      shell.lastErrorCode === CHATGPT_USAGE_LIMIT_CODE ||
      shell.lastErrorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE);
  return isInterrupted || isUsageLimited ? shell.latestRunId : null;
}
