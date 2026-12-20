import {
  isProviderCheckoutInvestigationCapable,
  type ProviderInstanceId,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { mergeEnvironmentSettings } from "../../hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
  sameScopedModelSelection,
} from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  matchingScopedModel,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { useSettingsScope } from "./SettingsScopeContext";
import type { ScopedModelKey } from "./scopedSettings";

export function useScopedModelMixed(key: ScopedModelKey): boolean {
  const { target, targets } = useSettingsScope();
  const byEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  return (
    target !== null &&
    targets.some(
      (other) =>
        !sameScopedModelSelection(
          target.settings[key],
          { settings: target.settings, providers: byEnvironment.get(target.environmentId) ?? [] },
          other.settings[key],
          { settings: other.settings, providers: byEnvironment.get(other.environmentId) ?? [] },
          key !== "fallbackModelSelection" && key !== "defaultModelSelection",
        ),
    )
  );
}

export function useScopedModelDisabledReason(
  settings: UnifiedSettings,
  entries: readonly ProviderInstanceEntry[],
  textGeneration = false,
  requireCheckoutInvestigation = false,
) {
  const gt = useGT();
  const { target, targets } = useSettingsScope();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const from = {
    settings,
    providers:
      (target && providersByEnvironment.get(target.environmentId)) ??
      entries.map((entry) => entry.snapshot),
  };
  return (instanceId: ProviderInstanceId, model: string): string | null => {
    for (const candidate of targets) {
      const environment = environments.find(
        (entry) => entry.environmentId === candidate.environmentId,
      );
      const unavailable = environment
        ? gt`This model is unavailable on ${{ environment: environment.label }}. Select that environment to choose its model separately.`
        : gt`This model is unavailable on a selected environment. Select that environment to choose its model separately.`;
      const providers = providersByEnvironment.get(candidate.environmentId);
      if (!environment?.serverConfig || !providers) continue;
      const local = matchingScopedModel(
        { instanceId, model },
        from,
        {
          settings: candidate.settings,
          providers,
        },
        textGeneration,
      );
      if (local === "generator") continue;
      if (!local || !entries.some((entry) => entry.instanceId === instanceId)) return unavailable;
      const eligibleProviders = requireCheckoutInvestigation
        ? providers.filter(isProviderCheckoutInvestigationCapable)
        : providers;
      const entry = applyProviderInstanceSettings(
        deriveProviderInstanceEntries(eligibleProviders),
        candidate.settings,
        candidate.projectId,
      ).find((option) => option.instanceId === local.instanceId);
      const optionsForInstance = textGeneration
        ? getTextGenerationModelOptionsByInstance
        : getCustomModelOptionsByInstance;
      const options = optionsForInstance(
        mergeEnvironmentSettings(candidate.settings, settings),
        eligibleProviders,
      ).get(local.instanceId);
      if (
        !entry?.enabled ||
        !entry.isAvailable ||
        !options?.some((option) => option.slug === model && !option.isUnavailable)
      ) {
        return unavailable;
      }
    }
    return null;
  };
}
