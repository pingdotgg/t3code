import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderCheckoutInvestigationCapable } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  matchingScopedModel,
  scopedModelSelectionsAreMixed,
  usesTextGeneration,
  type ScopedModelKey,
} from "@t3tools/client-runtime/scoped-model-selection";
import { useGT } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { offersScopedModel } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { useSettingsScope } from "./SettingsScopeContext";

export function useScopedModelMixed(key: ScopedModelKey): boolean {
  const { targets } = useSettingsScope();
  const byEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  return scopedModelSelectionsAreMixed(
    targets.map((target) => ({
      ...target,
      providers: byEnvironment.get(target.environmentId) ?? [],
    })),
    (target) => target.settings[key],
    usesTextGeneration(key),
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
  const offersModel = offersScopedModel(useClientSettings());
  const from = {
    projectId: target?.projectId ?? null,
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
      if (!environment?.serverConfig) continue;
      const providers = providersByEnvironment.get(candidate.environmentId) ?? [];
      const local = matchingScopedModel(
        { instanceId, model },
        from,
        { ...candidate, providers },
        textGeneration,
        offersModel,
      );
      if (local === "generator") continue;
      if (
        !local ||
        !entries.some((entry) => entry.instanceId === instanceId) ||
        (requireCheckoutInvestigation && !isProviderCheckoutInvestigationCapable(local))
      )
        return unavailable;
    }
    return null;
  };
}
