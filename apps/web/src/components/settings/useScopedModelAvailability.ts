import { chooseSeparateModel } from "@t3tools/client-runtime/provider-instance-settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  scopedModelSelectionsAreMixed,
  targetsLackingModel,
  usesTextGeneration,
  type ScopedModelKey,
  type ScopedModelSource,
} from "@t3tools/client-runtime/scoped-model-selection";
import { useGT } from "gt-react";

import { getClientSettings, useClientSettings } from "../../hooks/useSettings";
import { offersScopedModel, resolveAppModelSelectionState } from "../../modelSelection";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import {
  readEnvironmentProviders,
  useEnvironmentProvidersIgnoringCheckedAt,
} from "../../state/environments";
import type { ScopedSettingsTarget } from "./scopedSettings";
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

// A mixed switch clears every override. A model can differ even when every switch is on.
export function modelOverrideSwitch(targets: readonly ScopedSettingsTarget[], key: ScopedModelKey) {
  const checked = targets.some(({ settings }) => settings[key] !== null);
  return { checked, mixed: checked && targets.some(({ settings }) => settings[key] === null) };
}

export function readScopedModelSource(target: ScopedSettingsTarget): ScopedModelSource {
  return {
    projectId: target.projectId,
    settings: target.settings,
    providers: readEnvironmentProviders(target.environmentId) ?? [],
    providersFor: readEnvironmentProviders,
    offersModel: offersScopedModel(getClientSettings()),
  };
}

/** `chooseSeparateModel` over the selected environments: `preferred`, then each ready provider's. */
export function separateModelSeed(input: {
  readonly key: ScopedModelKey;
  readonly targets: readonly ScopedSettingsTarget[];
  readonly source: ScopedSettingsTarget | null;
  readonly settings: UnifiedSettings;
  readonly providers: readonly ServerProvider[];
  readonly entries: readonly ProviderInstanceEntry[];
  readonly preferred: ModelSelection;
}): ModelSelection {
  const { key, targets, source, settings, providers, entries, preferred } = input;
  if (source === null) return preferred;
  const modelSource = readScopedModelSource(source);
  const ready = new Set(
    entries.filter(isProviderInstancePickerReady).map((entry) => entry.instanceId),
  );
  return chooseSeparateModel({
    candidates: [
      preferred,
      ...providers
        .filter((provider) => ready.has(provider.instanceId))
        .map((provider) => resolveAppModelSelectionState(settings, [provider])),
    ],
    shownTarget: source,
    targetsLacking: (selection) => targetsLackingModel(targets, modelSource, { [key]: selection }),
  });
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
