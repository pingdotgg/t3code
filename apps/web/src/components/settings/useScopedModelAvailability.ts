import {
  isProviderCheckoutInvestigationCapable,
  type ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { mergeEnvironmentSettings, useClientSettings } from "../../hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
} from "../../modelSelection";
import type { ModelEsque } from "../chat/providerIconUtils";
import { useEnvironmentProviders } from "../../state/environments";
import { toastManager } from "../ui/toast";
import { useSettingsScope } from "./SettingsScopeContext";
import type { ScopedSettingsTarget } from "./scopedSettings";
import { useUpdateScopedSettings } from "./useScopedSettings";

const modelKeys = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
] as const satisfies readonly (keyof ServerSettings)[];

export type ModelKey = (typeof modelKeys)[number];

export function isModelSetting(key: keyof ServerSettings): key is ModelKey {
  return modelKeys.some((candidate) => candidate === key);
}

type ModelOptions = ReadonlyMap<ProviderInstanceId, readonly ModelEsque[]>;

export function useScopedModelSetting<K extends ModelKey>(
  key: K,
  copy?: { source: ScopedSettingsTarget; defaults: readonly ScopedSettingsTarget[] },
) {
  const gt = useGT();
  const { targets, target } = useSettingsScope();
  const clientSettings = useClientSettings();
  const providersByEnvironment = useEnvironmentProviders();
  const update = useUpdateScopedSettings();
  const source = copy?.source ?? target;
  const destinations = copy?.defaults ?? targets;
  const textGeneration = key !== "defaultModelSelection" && key !== "fallbackModelSelection";
  const optionsForInstance = textGeneration
    ? getTextGenerationModelOptionsByInstance
    : getCustomModelOptionsByInstance;
  const sourceProviders = source && providersByEnvironment.get(source.environmentId);
  const catalogs = destinations.map((candidate) => {
    const { settings, projectId, environmentId } = candidate;
    const providers = (providersByEnvironment.get(environmentId) ?? []).filter((provider) => {
      const { instanceId } = provider;
      return (
        provider.availability !== "unavailable" &&
        resolveProjectProviderInstanceEnabled(settings, projectId, instanceId) &&
        sourceProviders?.some(
          (entry) => entry.instanceId === instanceId && entry.driver === provider.driver,
        ) &&
        (key !== "reviewGuideModelSelection" || isProviderCheckoutInvestigationCapable(provider)) &&
        !(
          textGeneration &&
          (textGeneratorForSelection(settings, instanceId) ||
            (source && textGeneratorForSelection(source.settings, instanceId)))
        )
      );
    });
    return {
      candidate,
      options: optionsForInstance(mergeEnvironmentSettings(settings, clientSettings), providers),
    };
  });

  // Keep the displayed provider's order, then include models only other machines offer.
  const pickerOptions = (shown: ModelOptions): ModelOptions => {
    if (destinations.length < 2) return shown;
    const merged = new Map(shown);
    for (const [id, models] of shown) {
      const choices = new Map(models.map((model) => [model.slug, model]));
      for (const { options } of catalogs) {
        for (const model of options.get(id) ?? []) {
          const existing = choices.get(model.slug);
          if (!model.isUnavailable && (!existing || existing.isUnavailable))
            choices.set(model.slug, model);
        }
      }
      merged.set(id, [...choices.values()]);
    }
    return merged;
  };

  const supports = (
    { candidate, options }: (typeof catalogs)[number],
    instanceId: ProviderInstanceId,
    model: string,
  ) => {
    const shownGenerator =
      textGeneration && source && textGeneratorForSelection(source.settings, instanceId);
    if (shownGenerator) {
      // Only the shown generator's catalog is loaded. Other machines must reach the same API.
      const generator = textGeneratorForSelection(candidate.settings, instanceId);
      return (
        key !== "reviewGuideModelSelection" &&
        generator?.enabled &&
        generator.kind === shownGenerator.kind &&
        generator.baseUrl === shownGenerator.baseUrl
      );
    }
    return options
      .get(instanceId)
      ?.some((option) => option.slug === model && !option.isUnavailable);
  };

  const unavailable = gt`This model is unavailable on all selected environments.`;
  const disabledReason = (instanceId: ProviderInstanceId, model: string) =>
    catalogs.some((catalog) => supports(catalog, instanceId, model)) ? null : unavailable;
  const setModel = (selection: ServerSettings[K]) => {
    if (!selection) {
      update({ [key]: null });
      return;
    }
    const supported = catalogs.flatMap((catalog) =>
      supports(catalog, selection.instanceId, selection.model) ? [catalog.candidate] : [],
    );
    if (supported.length === 0) {
      toastManager.add({ type: "error", title: unavailable });
      return;
    }
    if (supported.length < destinations.length) {
      const skipped = destinations.filter((candidate) => !supported.includes(candidate));
      const environments = [...new Set(skipped.map((candidate) => candidate.label))].join(", ");
      toastManager.add({
        type: "warning",
        title: gt`Model unavailable on ${{ environments }}. Kept the existing selection there.`,
      });
    }
    update(
      { [key]: selection },
      {
        targets: supported,
        ...(copy ? { onlyDefaults: { key } } : {}),
      },
    );
  };
  return { pickerOptions, disabledReason, setModel };
}
