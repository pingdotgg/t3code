import { chooseSeparateModel } from "@t3tools/client-runtime/provider-instance-settings";
import {
  isModelSelectionKey,
  localProviderInstanceId,
} from "@t3tools/client-runtime/scoped-model-selection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderCheckoutInvestigationCapable,
  type ServerProvider,
} from "@t3tools/contracts/server";
import {
  type ClientSettings,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
  textGeneratorForSelection,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import { useGT } from "gt-react";

import { getClientSettings, mergeEnvironmentSettings } from "../../hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import {
  readEnvironmentProviders,
  useEnvironmentProvidersIgnoringCheckedAt,
} from "../../state/environments";
import type { ScopedSettingsTarget } from "./scopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";

type ModelSettingKey = Extract<keyof ServerSettings, `${string}ModelSelection`>;

const isModelSettingKey = (key: string): key is ModelSettingKey => key.endsWith("ModelSelection");

function lacksModel(
  { settings, projectId }: ScopedSettingsTarget,
  providers: readonly ServerProvider[] | undefined,
  key: ModelSettingKey,
  { instanceId: sourceInstanceId, model }: Pick<ModelSelection, "instanceId" | "model">,
  source: {
    readonly settings: Pick<ServerSettings, "textGenerators">;
    readonly driver: ProviderDriverKind | undefined;
    readonly providers: readonly ServerProvider[] | undefined;
  },
  clientSettings: ClientSettings,
): boolean {
  const textGeneration = key !== "defaultModelSelection" && key !== "fallbackModelSelection";
  if (textGeneration) {
    const shownGenerator = textGeneratorForSelection(source.settings, sourceInstanceId);
    const generator = textGeneratorForSelection(settings, sourceInstanceId);
    if (shownGenerator !== undefined || generator !== undefined) {
      // Only the shown environment's model list is loaded; elsewhere it must reach the same API.
      return (
        !generator?.enabled ||
        generator.kind !== shownGenerator?.kind ||
        generator.baseUrl !== shownGenerator.baseUrl
      );
    }
  }
  if (!providers) return false;
  const instanceId = localProviderInstanceId(sourceInstanceId, source.providers, providers);
  if (instanceId === null) return true;
  const eligibleProviders =
    key === "reviewGuideModelSelection"
      ? providers.filter(isProviderCheckoutInvestigationCapable)
      : providers;
  const entry = applyProviderInstanceSettings(
    deriveProviderInstanceEntries(eligibleProviders),
    settings,
    projectId,
  ).find((option) => option.instanceId === instanceId);
  const optionsForInstance = textGeneration
    ? getTextGenerationModelOptionsByInstance
    : getCustomModelOptionsByInstance;
  const options = optionsForInstance(
    mergeEnvironmentSettings(settings, clientSettings),
    eligibleProviders,
  ).get(instanceId);
  return (
    !entry?.enabled ||
    !entry.isAvailable ||
    (source.driver !== undefined && entry.driverKind !== source.driver) ||
    !options?.some((option) => option.slug === model && !option.isUnavailable)
  );
}

/**
 * Provider instances for telling whether `keys` differ across `targets`. Only a model selection
 * on more than one environment needs them, so every other row gets an empty map and no updates.
 */
export function useScopedModelProviders(
  targets: readonly Pick<ScopedSettingsTarget, "environmentId">[],
  keys: readonly (keyof ServerSettings)[],
) {
  return useEnvironmentProvidersIgnoringCheckedAt(
    keys.some(isModelSelectionKey) &&
      targets.some((target) => target.environmentId !== targets[0]?.environmentId),
  );
}

/** The targets that cannot run a model `patch` sets, read when it is saved. */
export function targetsLackingModel(
  targets: readonly ScopedSettingsTarget[],
  source: ScopedSettingsTarget,
  patch: ServerSettingsPatch,
  providersFor: (
    environmentId: EnvironmentId,
  ) => readonly ServerProvider[] | undefined = readEnvironmentProviders,
): readonly ScopedSettingsTarget[] {
  return Object.keys(patch)
    .filter(isModelSettingKey)
    .flatMap((key) => {
      const { instanceId, model } = patch[key] ?? {};
      // A reset goes everywhere: a server without the default model falls back by itself.
      if (
        instanceId === undefined ||
        model === undefined ||
        Equal.equals(patch[key], DEFAULT_SERVER_SETTINGS[key])
      ) {
        return [];
      }
      const providers = providersFor(source.environmentId);
      const driver = providers?.find((provider) => provider.instanceId === instanceId)?.driver;
      return targets.filter((target) =>
        lacksModel(
          target,
          providersFor(target.environmentId),
          key,
          { instanceId, model },
          { settings: source.settings, driver, providers },
          getClientSettings(),
        ),
      );
    });
}

/** `chooseSeparateModel` over the selected environments: `preferred`, then each ready provider's. */
export function separateModelSeed(input: {
  readonly key: ModelSettingKey;
  readonly targets: readonly ScopedSettingsTarget[];
  readonly source: ScopedSettingsTarget | null;
  readonly settings: UnifiedSettings;
  readonly providers: readonly ServerProvider[];
  readonly entries: readonly ProviderInstanceEntry[];
  readonly preferred: ModelSelection;
}): ModelSelection {
  const { key, targets, source, settings, providers, entries, preferred } = input;
  if (source === null) return preferred;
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
    targetsLacking: (selection) => targetsLackingModel(targets, source, { [key]: selection }),
  });
}

/** Why no selected environment can run a model. Saving skips the ones that lack it. */
export function useScopedModelDisabledReason(
  key: ModelSettingKey,
  settings: UnifiedSettings,
  entries: readonly ProviderInstanceEntry[],
) {
  const gt = useGT();
  const { targets, target: shown } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const providers = shown ? providersByEnvironment.get(shown.environmentId) : undefined;
  return (instanceId: ProviderInstanceId, model: string): string | null => {
    const driver = entries.find((entry) => entry.instanceId === instanceId)?.driverKind;
    const first = targets[0];
    return first !== undefined &&
      targets.every((target) =>
        lacksModel(
          target,
          providersByEnvironment.get(target.environmentId),
          key,
          { instanceId, model },
          { settings, driver, providers },
          settings,
        ),
      )
      ? gt`This model is unavailable on ${{ environment: first.label }}. Select that environment to choose its model separately.`
      : null;
  };
}
