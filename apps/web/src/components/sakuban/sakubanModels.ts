import { useAtomValue } from "@effect/atom-react";
import { isReasoningControl } from "@t3tools/client-runtime/model-traits";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  createModelSelection,
  getProviderOptionCurrentLabel,
  normalizeSelectionOptions,
} from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useState } from "react";

import { resolveModelPickerSelectedModel } from "~/components/chat/ModelPickerContent";
import { getTriggerDisplayModelName, type ModelEsque } from "~/components/chat/providerIconUtils";
import { getTraitsSectionVisibility } from "~/components/chat/TraitsPicker";
import { rememberedModelOptions } from "~/components/chat/useComposerSelection";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import {
  isProviderInstancePickerReady,
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "~/providerInstances";
import { providersIgnoringCheckedAtAtom } from "~/state/server";

const LAST_MODELS_STORAGE_KEY = "t3code:sakuban:last-models";
const LastModelsSchema = Schema.NullOr(Schema.Array(Schema.String));
const LAST_MODEL_OPTIONS_STORAGE_KEY = "t3code:sakuban:last-model-options";
const LastModelOptionsSchema = Schema.Record(Schema.String, Schema.Array(ProviderOptionSelection));
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);
const HIDDEN_COMPOSER_FOOTER_OPTION_IDS = new Set(["serviceTier", "fastMode", "ultracode"]);

function filterColumnOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined) return undefined;
  return options.filter((opt) => !HIDDEN_COMPOSER_FOOTER_OPTION_IDS.has(opt.id));
}

interface SakubanSelectedModel {
  readonly key: string;
  readonly label: string;
  readonly effortLabel: string | null;
  readonly entry: ProviderInstanceEntry;
  readonly selection: ModelSelection;
}

function toModelKey(instanceId: ProviderInstanceId, model: string): string {
  return `${instanceId}:${model}`;
}

function parseModelKey(
  raw: string,
): { readonly instanceId: ProviderInstanceId; readonly model: string } | null {
  const idx = raw.indexOf(":");
  if (idx <= 0 || idx >= raw.length - 1) return null;
  const decoded = decodeProviderInstanceId(raw.slice(0, idx));
  const model = raw.slice(idx + 1);
  if (Option.isNone(decoded) || !model) return null;
  return { instanceId: decoded.value, model };
}

function resolveSelectedModel(
  instanceId: ProviderInstanceId,
  model: string,
  entryById: ReadonlyMap<ProviderInstanceId, ProviderInstanceEntry>,
  optionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>,
  savedOptionsByKey: Readonly<Record<string, ReadonlyArray<ProviderOptionSelection>>>,
  onLabel: string,
  offLabel: string,
  explicitOptions?: ModelSelection["options"],
): SakubanSelectedModel | null {
  const entry = entryById.get(instanceId);
  if (!entry || !isProviderInstancePickerReady(entry)) return null;
  const options = optionsByInstance.get(instanceId) ?? [];
  const option = resolveModelPickerSelectedModel({
    driverKind: entry.driverKind,
    model,
    options,
  });
  if (!option || option.isUnavailable) return null;
  const key = toModelKey(instanceId, option.slug);
  const modelCapabilities = entry.models.find((c) => c.slug === option.slug)?.capabilities;
  const rawOptions = filterColumnOptions(
    savedOptionsByKey[key] ?? explicitOptions ?? rememberedModelOptions(instanceId, option.slug),
  );
  const selection = normalizeSelectionOptions(
    createModelSelection(instanceId, option.slug, rawOptions),
    entry.driverKind,
    modelCapabilities,
  );
  const visibility = getTraitsSectionVisibility({
    provider: entry.driverKind,
    models: entry.models,
    model: option.slug,
    modelOptions: selection.options,
    promptUltrathink: "none",
    allowPromptInjectedEffort: false,
  });
  const reasoningSelect = visibility.selectDescriptors.find(isReasoningControl) ?? null;
  const effortLabel = reasoningSelect
    ? (getProviderOptionCurrentLabel(reasoningSelect) ?? null)
    : visibility.thinkingDescriptor
      ? `${visibility.thinkingDescriptor.label} ${visibility.thinkingEnabled === true ? onLabel : offLabel}`
      : null;
  return {
    key,
    label: getTriggerDisplayModelName(option, entry.driverKind),
    effortLabel,
    entry,
    selection,
  };
}

export function useSakubanModels(
  environmentId: EnvironmentId,
  project: EnvironmentProject,
): {
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly selected: ReadonlyArray<SakubanSelectedModel>;
  readonly inspected: SakubanSelectedModel | null;
  readonly activeInstanceId: ProviderInstanceId | null;
  readonly activeModel: string;
  readonly setInspectedKey: (key: string | null) => void;
  readonly setModelOptions: (
    instanceId: ProviderInstanceId,
    model: string,
    nextOptions: ReadonlyArray<ProviderOptionSelection> | undefined,
  ) => void;
  readonly toggleModel: (instanceId: ProviderInstanceId, model: string) => void;
  readonly removeModel: (key: string) => void;
  readonly clearModels: () => void;
} {
  const gt = useGT();
  const onLabel = gt({ context: "option state" })`On`;
  const offLabel = gt({ context: "option state" })`Off`;
  const rawProviders = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const providers = resolveProvidersForCwd(rawProviders, project.workspaceRoot);
  const settings = useEnvironmentSettings(environmentId);
  const [rememberedKeys, setRememberedKeys] = useLocalStorage(
    `${LAST_MODELS_STORAGE_KEY}:${environmentId}`,
    null,
    LastModelsSchema,
  );
  const [savedOptionsByKey, setSavedOptionsByKey] = useLocalStorage(
    `${LAST_MODEL_OPTIONS_STORAGE_KEY}:${environmentId}`,
    {},
    LastModelOptionsSchema,
  );
  const [inspectedKey, setInspectedKey] = useState<string | null>(null);

  const instanceEntries = providerInstanceEntriesFor(providers, settings, project.id);
  const entryById = new Map(instanceEntries.map((entry) => [entry.instanceId, entry] as const));
  const baseOptionsByInstance = getCustomModelOptionsByInstance(settings, providers);

  const resolveDefaultModel = (): SakubanSelectedModel | null => {
    const projectResolved = resolveProjectSettings(settings, project.id, project);
    const projectDefault = projectResolved.settings.defaultModelSelection;
    if (projectDefault) {
      const resolved = resolveSelectedModel(
        projectDefault.instanceId,
        projectDefault.model,
        entryById,
        baseOptionsByInstance,
        savedOptionsByKey,
        onLabel,
        offLabel,
        projectDefault.options,
      );
      if (resolved) return resolved;
    }

    const skipEnvDefault =
      projectResolved.sources.defaultModelSelection === "project" && projectDefault === null;
    if (!skipEnvDefault && settings.defaultModelSelection) {
      const resolved = resolveSelectedModel(
        settings.defaultModelSelection.instanceId,
        settings.defaultModelSelection.model,
        entryById,
        baseOptionsByInstance,
        savedOptionsByKey,
        onLabel,
        offLabel,
        settings.defaultModelSelection.options,
      );
      if (resolved) return resolved;
    }

    const providerDefault = resolveProjectDefaultProviderModelSelection(
      providers,
      settings,
      project.id,
    );
    if (providerDefault) {
      const resolved = resolveSelectedModel(
        providerDefault.instanceId,
        providerDefault.model,
        entryById,
        baseOptionsByInstance,
        savedOptionsByKey,
        onLabel,
        offLabel,
        providerDefault.options,
      );
      if (resolved) return resolved;
    }

    const readyEntry =
      instanceEntries.find(isProviderInstancePickerReady) ?? instanceEntries[0] ?? null;
    if (!readyEntry) return null;
    const options = baseOptionsByInstance.get(readyEntry.instanceId) ?? [];
    const firstModel =
      options.find((model) => !model.isLegacy && !model.isUnavailable) ??
      options.find((model) => !model.isUnavailable);
    return firstModel
      ? resolveSelectedModel(
          readyEntry.instanceId,
          firstModel.slug,
          entryById,
          baseOptionsByInstance,
          savedOptionsByKey,
          onLabel,
          offLabel,
        )
      : null;
  };

  let selected: SakubanSelectedModel[] = [];
  let usedFallback = false;
  if (rememberedKeys === null) {
    const fallback = resolveDefaultModel();
    if (fallback) {
      selected = [fallback];
      usedFallback = true;
    }
  } else {
    const seen = new Set<string>();
    for (const raw of rememberedKeys) {
      const parsed = parseModelKey(raw);
      if (!parsed) continue;
      const resolved = resolveSelectedModel(
        parsed.instanceId,
        parsed.model,
        entryById,
        baseOptionsByInstance,
        savedOptionsByKey,
        onLabel,
        offLabel,
      );
      if (resolved && !seen.has(resolved.key)) {
        seen.add(resolved.key);
        selected.push(resolved);
      }
    }
    if (rememberedKeys.length > 0 && selected.length === 0) {
      const fallback = resolveDefaultModel();
      if (fallback) {
        selected = [fallback];
        usedFallback = true;
      }
    }
  }

  const inspected = selected.find((item) => item.key === inspectedKey) ?? selected.at(-1) ?? null;

  const firstReadyEntry =
    instanceEntries.find(isProviderInstancePickerReady) ?? instanceEntries[0] ?? null;
  const activeInstanceId =
    inspected?.selection.instanceId ??
    selected[0]?.selection.instanceId ??
    firstReadyEntry?.instanceId ??
    null;
  const activeModel =
    inspected?.selection.model ??
    selected[0]?.selection.model ??
    (activeInstanceId ? (baseOptionsByInstance.get(activeInstanceId)?.[0]?.slug ?? "") : "");

  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    activeInstanceId ?? undefined,
    activeModel || undefined,
  );

  const toggleModel = (instanceId: ProviderInstanceId, model: string) => {
    const key = toModelKey(instanceId, model);
    const isCurrentlySelected = selected.some((item) => item.key === key);
    if (isCurrentlySelected) {
      if (key === inspectedKey) {
        setInspectedKey(null);
      }
      if (usedFallback || selected.length === 1) {
        setRememberedKeys([]);
      } else {
        const base = rememberedKeys ?? selected.map((item) => item.key);
        setRememberedKeys(base.filter((other) => other !== key));
      }
      return;
    }
    setInspectedKey(key);
    const base = usedFallback
      ? [...(rememberedKeys ?? []), ...selected.map((item) => item.key)]
      : (rememberedKeys ?? selected.map((item) => item.key));
    setRememberedKeys(base.includes(key) ? base : [...base, key]);
  };

  const removeModel = (key: string) => {
    if (key === inspectedKey) {
      setInspectedKey(null);
    }
    if (usedFallback || (selected.length === 1 && selected[0]?.key === key)) {
      setRememberedKeys([]);
      return;
    }
    const base = rememberedKeys ?? selected.map((item) => item.key);
    setRememberedKeys(base.filter((other) => other !== key));
  };

  const clearModels = () => {
    setInspectedKey(null);
    setRememberedKeys([]);
  };

  const setModelOptions = (
    instanceId: ProviderInstanceId,
    model: string,
    nextOptions: ReadonlyArray<ProviderOptionSelection> | undefined,
  ) => {
    const key = toModelKey(instanceId, model);
    setSavedOptionsByKey((prev) => ({
      ...prev,
      // Keep an explicit empty array when the user chooses the model's built-in default so
      // it overrides any project/environment default or sticky composer option.
      [key]: filterColumnOptions(nextOptions) ?? [],
    }));
  };

  return {
    instanceEntries,
    modelOptionsByInstance,
    selected,
    inspected,
    activeInstanceId,
    activeModel,
    setInspectedKey,
    setModelOptions,
    toggleModel,
    removeModel,
    clearModels,
  };
}
