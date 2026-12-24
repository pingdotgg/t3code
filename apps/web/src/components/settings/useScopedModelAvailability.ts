import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  scopedModelSelectionsAreMixed,
  targetsLackingModel,
  usesTextGeneration,
  type ScopedModelKey,
} from "@t3tools/client-runtime/scoped-model-selection";
import { useGT } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { offersScopedModel } from "../../modelSelection";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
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

/** Why no selected environment can run a model. Saving skips the ones that lack it. */
export function useScopedModelDisabledReason(key: ScopedModelKey, settings: UnifiedSettings) {
  const gt = useGT();
  const { target, targets } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const offersModel = offersScopedModel(useClientSettings());
  const source = {
    projectId: target?.projectId ?? null,
    settings,
    providers: (target && providersByEnvironment.get(target.environmentId)) ?? [],
    providersFor: providersByEnvironment.get.bind(providersByEnvironment),
    offersModel,
  };
  return (instanceId: ProviderInstanceId, model: string): string | null => {
    const first = targets[0];
    return first !== undefined &&
      targetsLackingModel(targets, source, { [key]: { instanceId, model } }).length ===
        targets.length
      ? gt`This model is unavailable on ${{ environment: first.label }}. Select that environment to choose its model separately.`
      : null;
  };
}
