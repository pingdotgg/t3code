import type { ModelSelection, ProjectId } from "@t3tools/contracts";
import {
  createModelSelection,
  getProviderOptionCurrentLabel,
  getProviderOptionDescriptors,
  pickModelSelection,
} from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { T, useGT } from "gt-react";

import { ProviderModelPicker } from "../../components/chat/ProviderModelPicker";
import { TraitsPicker } from "../../components/chat/TraitsPicker";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
} from "../../components/settings/settingsLayout";
import { usePrimarySettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { getProviderModelCapabilities } from "../../providerModels";
import { localizeProviderOptionDescriptors } from "../../providerOptionLabels";
import {
  type ProviderInstanceEntry,
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import type { AiValueSource } from "./personalAi.logic";

/**
 * This computer's models, for an AI that runs here: the provider entries, and what a new thread
 * in `projectId` starts with (the project's default model, else the automatic pick).
 */
export function useLocalAiModels(projectId: ProjectId | null) {
  const environmentId = usePrimaryEnvironmentId();
  const settings = usePrimarySettings();
  const providersByEnvironment = useEnvironmentProviders();
  const projects = useProjects();
  const providers =
    (environmentId === null ? undefined : providersByEnvironment.get(environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const project = projects.find(
    (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
  );
  const projectDefault =
    resolveProjectSettings(settings, projectId, project).settings.defaultModelSelection ??
    resolveProjectDefaultProviderModelSelection(providers, settings, projectId);
  return {
    environmentId,
    settings,
    providers,
    entries: providerInstanceEntriesFor(providers, settings, projectId),
    projectDefault,
  };
}

/** "Model · effort" as the pickers name them, e.g. for the value a default resolves to. */
export function modelSelectionLabel(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  selection: ModelSelection,
  resolve: MessageResolver,
): string {
  const entry = entries.find((candidate) => candidate.instanceId === selection.instanceId);
  if (entry === undefined) return selection.model;
  const model = entry.models.find((candidate) => candidate.slug === selection.model);
  const descriptors = localizeProviderOptionDescriptors(
    getProviderOptionDescriptors({
      caps: getProviderModelCapabilities(entry.models, selection.model, entry.driverKind),
      selections: selection.options,
    }),
    resolve,
  );
  const effort = getProviderOptionCurrentLabel(
    descriptors.find(
      (descriptor) =>
        descriptor.type === "select" &&
        descriptor.id !== "agent" &&
        descriptor.id !== "contextWindow",
    ),
  );
  const name = model?.name ?? selection.model;
  return effort === undefined ? name : `${name} · ${effort}`;
}

/**
 * A model and its reasoning effort for an AI on this computer, or (null) a default shown as
 * `defaultLabel`. Effort lists only what the chosen model supports; picking another model starts
 * it without options.
 */
export function AiModelChoice({
  projectId,
  value,
  defaultLabel,
  ariaLabel,
  resetLabel,
  onChange,
}: {
  readonly projectId: ProjectId | null;
  readonly value: ModelSelection | null;
  readonly defaultLabel: string;
  readonly ariaLabel: string;
  readonly resetLabel: string;
  readonly onChange: (next: ModelSelection | null) => void;
}) {
  const gt = useGT();
  const { environmentId, settings, providers, entries, projectDefault } =
    useLocalAiModels(projectId);
  const shown = value ?? projectDefault;
  if (shown === null) {
    return (
      <span className="text-sm text-muted-foreground">
        <T>No providers available</T>
      </span>
    );
  }
  const activeEntry =
    value === null ? undefined : entries.find((entry) => entry.instanceId === value.instanceId);
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={shown.instanceId}
        model={shown.model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={getCustomModelOptionsByInstance(
          settings,
          providers,
          shown.instanceId,
          shown.model,
        )}
        isComposerOwned={false}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        triggerAriaLabel={ariaLabel}
        {...(value === null ? { triggerLabel: defaultLabel } : {})}
        onInstanceModelChange={(instanceId, model) =>
          onChange(pickModelSelection(value, instanceId, model))
        }
      />
      {value !== null && activeEntry !== undefined ? (
        <TraitsPicker
          provider={activeEntry.driverKind}
          models={activeEntry.models}
          model={value.model}
          modelOptions={value.options ?? []}
          allowPromptInjectedEffort={false}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(options) =>
            onChange(createModelSelection(value.instanceId, value.model, options))
          }
        />
      ) : null}
      {value !== null ? (
        <SettingResetButton
          ariaLabel={resetLabel}
          tooltip={gt("Use the default")}
          onClick={() => onChange(null)}
        />
      ) : null}
    </div>
  );
}

/** The value an AI ends up with, and which setting it comes from. */
export function EffectiveNote({
  value,
  source,
}: {
  readonly value: string;
  readonly source: AiValueSource;
}) {
  const gt = useGT();
  switch (source) {
    case "group":
      return gt("Now: {value}, set for this group", { value });
    case "personal":
      return gt("Now: {value}, from your AI's default", { value });
    case "project":
      return gt("Now: {value}, the project's default for new threads", { value });
  }
}
