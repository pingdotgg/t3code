import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  resolveReportedProviderEnabled,
  type ServerSettings,
  textGeneratorForSelection,
} from "@t3tools/contracts/settings";
import { readCustomModelEntries } from "@t3tools/shared/model";
import * as Equal from "effect/Equal";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";

/** The settings that save a model, on the pages where one row edits every selected environment. */
export type ModelSettingKey =
  | "defaultModelSelection"
  | "fallbackModelSelection"
  | "textGenerationModelSelection";

export interface ModelSettingTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
  /** Null until the environment's provider list arrives. */
  readonly providers: ReadonlyArray<ServerProvider> | null;
}

/** How a model setting reads while no model is chosen. */
export const UNSET_MODEL_LABELS: Readonly<Record<ModelSettingKey, string | Msg>> = {
  defaultModelSelection: msg("Automatic"),
  fallbackModelSelection: msg({ context: "no fallback model" })`None`,
  textGenerationModelSelection: msg("Automatic"),
};

/**
 * What clearing the setting saves. Text generation has no null: with its default selection, the
 * server writes text with another provider when that one cannot run.
 */
export const unsetModelSetting = (key: ModelSettingKey): ModelSelection | null =>
  DEFAULT_SERVER_SETTINGS[key];

const findProvider = (
  providers: ReadonlyArray<ServerProvider> | null,
  instanceId: ProviderInstanceId,
) => providers?.find((provider) => provider.instanceId === instanceId);

/** A saved selection can name a model by an alias. */
const findModel = (provider: ServerProvider | undefined, slug: string) =>
  provider?.models.find((model) => model.slug === slug) ??
  provider?.models.find((model) => model.aliases?.includes(slug) === true);

/** A saved model's name from the first target that lists it: the one shown may not. */
export const savedModelName = (
  targets: ReadonlyArray<Pick<ModelSettingTarget, "providers">>,
  { instanceId, model }: Pick<ModelSelection, "instanceId" | "model">,
): string | undefined => {
  for (const { providers } of targets) {
    const found = findModel(findProvider(providers, instanceId), model);
    if (found) return found.name;
  }
  return undefined;
};

/** Why the provider of a saved model cannot run it, or null when it can. */
export function modelProviderNote(
  provider:
    | { readonly displayName: string; readonly enabled: boolean; readonly isAvailable: boolean }
    | undefined,
  resolve: M = mSource,
): string | null {
  if (!provider) return resolve(msg("This provider is not available on this environment."));
  if (!provider.enabled) return resolve(msg`${{ provider: provider.displayName }} is turned off.`);
  return provider.isAvailable
    ? null
    : resolve(msg`${{ provider: provider.displayName }} is unavailable.`);
}

/** What a model setting's row shows for the selected environments or checkouts. */
export function describeModelSetting(
  targets: ReadonlyArray<ModelSettingTarget>,
  key: ModelSettingKey,
  resolve: M = mSource,
): {
  /** Null when the targets differ or no model is chosen. */
  readonly selection: ModelSelection | null;
  readonly unset: boolean;
  readonly value: string;
  readonly note: string | null;
} {
  const first = targets[0];
  const saved = first?.settings[key] ?? null;
  const mixed = targets.some((target) => !Equal.equals(target.settings[key], saved));
  if (first === undefined || mixed) {
    return {
      selection: null,
      unset: false,
      value: resolve(msg({ context: "values differ across targets" })`Mixed`),
      note: null,
    };
  }
  if (saved === null || Equal.equals(saved, unsetModelSetting(key))) {
    return { selection: null, unset: true, value: resolve(UNSET_MODEL_LABELS[key]), note: null };
  }
  const labelsByNote = new Map<string, Set<string>>();
  let noted = 0;
  for (const target of targets) {
    const note = savedModelNote(target, key, saved.instanceId, resolve);
    if (note === null) continue;
    noted += 1;
    labelsByNote.set(note, (labelsByNote.get(note) ?? new Set()).add(target.label));
  }
  const [only] = labelsByNote.keys();
  return {
    selection: saved,
    unset: false,
    value: savedModelName(targets, saved) ?? saved.model,
    // One reason for every target needs no names; otherwise each reason names the ones it is for.
    note:
      only === undefined
        ? null
        : labelsByNote.size === 1 && noted === targets.length
          ? only
          : Array.from(labelsByNote, ([note, labels]) => `${[...labels].join(", ")}: ${note}`).join(
              " · ",
            ),
  };
}

/** Why one target cannot run the model saved on it, or null when it can. */
function savedModelNote(
  { projectId, providers, settings }: ModelSettingTarget,
  key: ModelSettingKey,
  instanceId: ProviderInstanceId,
  resolve: M,
): string | null {
  if (providers === null) return null;
  const generator =
    key === "textGenerationModelSelection"
      ? textGeneratorForSelection(settings, instanceId)
      : undefined;
  if (generator) {
    return modelProviderNote(
      {
        displayName: generator.label || instanceId,
        enabled: generator.enabled,
        isAvailable: true,
      },
      resolve,
    );
  }
  const provider = findProvider(providers, instanceId);
  return modelProviderNote(
    provider && {
      displayName: resolveProviderInstanceDisplayName(provider),
      enabled: resolveReportedProviderEnabled(settings, projectId, provider),
      isAvailable: provider.availability !== "unavailable",
    },
    resolve,
  );
}

/** Whether `target` can run the model `selection` names on the environment shown in the picker. */
function offersModel(
  target: ModelSettingTarget,
  shown: ModelSettingTarget,
  selection: Pick<ModelSelection, "instanceId" | "model">,
  options: { readonly textGeneration?: boolean },
): boolean {
  const { instanceId, model } = selection;
  const { settings } = target;
  if (options.textGeneration === true) {
    const generator = textGeneratorForSelection(settings, instanceId);
    const shownGenerator = textGeneratorForSelection(shown.settings, instanceId);
    if (generator !== undefined || shownGenerator !== undefined) {
      // Only the shown environment's model list is loaded; elsewhere it must reach the same API.
      return (
        generator?.enabled === true &&
        generator.kind === shownGenerator?.kind &&
        generator.baseUrl === shownGenerator.baseUrl
      );
    }
  }
  if (target.providers === null) return true;
  const provider = findProvider(target.providers, instanceId);
  if (
    provider === undefined ||
    provider.driver !== findProvider(shown.providers, instanceId)?.driver ||
    provider.availability === "unavailable" ||
    !resolveReportedProviderEnabled(settings, target.projectId, provider) ||
    (options.textGeneration === true && provider.supportsTextGeneration === false)
  ) {
    return false;
  }
  const listed = findModel(provider, model);
  if (options.textGeneration === true && listed?.supportsTextGeneration === false) return false;
  if (listed !== undefined && !listed.isCustom) {
    return (
      settings.providerModelPreferences?.[instanceId]?.hiddenModels?.includes(listed.slug) !== true
    );
  }
  // The provider's list can lag behind a removed custom model, so the settings decide.
  const config = settings.providerInstances[instanceId]?.config;
  return (
    provider.driver !== "antigravity" &&
    config !== null &&
    typeof config === "object" &&
    readCustomModelEntries((config as { readonly customModels?: unknown }).customModels).some(
      ({ slug }) => slug === model,
    )
  );
}

/** Whether a target can run a model picked from the list of `shown`. */
export const offersPickedModel =
  (input: {
    readonly textGeneration?: boolean;
    /** The one whose models the picker lists. */
    readonly shown: ModelSettingTarget;
    readonly selection: Pick<ModelSelection, "instanceId" | "model">;
  }) =>
  (target: ModelSettingTarget): boolean =>
    offersModel(target, input.shown, input.selection, input);

/** Keeps the saved model on every target that can't run a picked one, and says which those are. */
export function skipTargetsWithoutModel<
  Target extends {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId | null;
    readonly label: string;
  },
>(
  targets: ReadonlyArray<Target>,
  canRun: (target: Target) => boolean,
  resolve: M = mSource,
): {
  /** Whether a target keeps its saved model. */
  readonly keeps: (target: Pick<Target, "environmentId" | "projectId">) => boolean;
  /** To show next to the save, or null when the model goes everywhere. */
  readonly note: string | null;
} {
  const lacking = targets.filter((target) => !canRun(target));
  const note = resolve(
    msg`Model unavailable on ${{ environments: [...new Set(lacking.map(({ label }) => label))].join(", ") }}. Kept the existing selection there.`,
  );
  return {
    keeps: ({ environmentId, projectId }) =>
      lacking.some(
        (target) => target.environmentId === environmentId && target.projectId === projectId,
      ),
    note: lacking.length === 0 ? null : note,
  };
}

const textGenerationConfigs = new WeakMap<ServerConfig, ServerConfig>();

/** The config with only the providers and models that write text such as titles. */
export function textGenerationConfig(config: ServerConfig): ServerConfig {
  let filtered = textGenerationConfigs.get(config);
  if (filtered === undefined) {
    filtered = {
      ...config,
      providers: config.providers.flatMap((provider) =>
        provider.supportsTextGeneration === false
          ? []
          : [
              {
                ...provider,
                models: provider.models.filter((model) => model.supportsTextGeneration !== false),
              },
            ],
      ),
    };
    textGenerationConfigs.set(config, filtered);
  }
  return filtered;
}
