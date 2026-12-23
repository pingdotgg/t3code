import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderCheckoutInvestigationCapable } from "@t3tools/contracts/server";
import { textGeneratorForSelection, type UnifiedSettings } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { mergeEnvironmentSettings } from "../../hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
} from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { useSettingsScope } from "./SettingsScopeContext";

export function useScopedModelDisabledReason(
  settings: UnifiedSettings,
  entries: readonly ProviderInstanceEntry[],
  textGeneration = false,
  requireCheckoutInvestigation = false,
) {
  const gt = useGT();
  const { targets } = useSettingsScope();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  return (instanceId: ProviderInstanceId, model: string): string | null => {
    const sourceEntry = entries.find((entry) => entry.instanceId === instanceId);
    const shownGenerator = textGeneratorForSelection(settings, instanceId);
    for (const candidate of targets) {
      const environment = environments.find(
        (entry) => entry.environmentId === candidate.environmentId,
      );
      const unavailable = environment
        ? gt`This model is unavailable on ${{ environment: environment.label }}. Select that environment to choose its model separately.`
        : gt`This model is unavailable on a selected environment. Select that environment to choose its model separately.`;
      const generator = textGeneratorForSelection(candidate.settings, instanceId);
      if (shownGenerator !== undefined || generator !== undefined) {
        // Only the shown environment's model list is loaded; elsewhere it must reach the same API.
        if (
          !generator?.enabled ||
          generator.kind !== shownGenerator?.kind ||
          generator.baseUrl !== shownGenerator.baseUrl
        ) {
          return unavailable;
        }
        continue;
      }
      const providers = providersByEnvironment.get(candidate.environmentId);
      if (!environment?.serverConfig || !providers) continue;
      const eligibleProviders = requireCheckoutInvestigation
        ? providers.filter(isProviderCheckoutInvestigationCapable)
        : providers;
      const entry = applyProviderInstanceSettings(
        deriveProviderInstanceEntries(eligibleProviders),
        candidate.settings,
        candidate.projectId,
      ).find((option) => option.instanceId === instanceId);
      const optionsForInstance = textGeneration
        ? getTextGenerationModelOptionsByInstance
        : getCustomModelOptionsByInstance;
      const options = optionsForInstance(
        mergeEnvironmentSettings(candidate.settings, settings),
        eligibleProviders,
      ).get(instanceId);
      if (
        !entry?.enabled ||
        !entry.isAvailable ||
        entry.driverKind !== sourceEntry?.driverKind ||
        !options?.some((option) => option.slug === model && !option.isUnavailable)
      ) {
        return unavailable;
      }
    }
    return null;
  };
}
