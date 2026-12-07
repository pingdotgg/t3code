import {
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

/** Where an explicitly chosen model for a job came from, to name it when it no longer works. */
export type ChosenModelSource = "task" | "group" | "personal" | "group-ai";

export interface ChosenModel {
  readonly selection: ModelSelection;
  readonly source: ChosenModelSource;
}

const SOURCE_LABELS: Record<ChosenModelSource, string> = {
  task: "The model picked when the task was handed to this AI",
  group: "The model in your AI's settings for this group",
  personal: "Your AI's default model",
  "group-ai": "The group AI's model in the group settings",
};

const modelOf = (provider: ServerProvider, model: string) =>
  provider.models.find((entry) => entry.slug === model || entry.aliases?.includes(model));

/**
 * Why a chosen model cannot start a thread now, or null when it can: its provider is gone, off or
 * unavailable, or no longer offers the model.
 */
export function chosenModelProblem(
  chosen: ChosenModel,
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId,
): string | null {
  const { selection } = chosen;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const label = `${SOURCE_LABELS[chosen.source]} (${selection.model})`;
  if (
    provider === undefined ||
    !provider.enabled ||
    !provider.installed ||
    !isProviderAvailable(provider) ||
    !resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)
  ) {
    return `${label} belongs to a provider that is off or not available on this machine. Pick another model there.`;
  }
  if (modelOf(provider, selection.model) === undefined) {
    return `${label} is no longer offered by its provider. Pick another model there.`;
  }
  return null;
}

/**
 * The selection with only the options (such as reasoning effort) its model offers, with values it
 * accepts; a model the providers do not list keeps what it has.
 */
export function withSupportedOptions(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection {
  if (selection.options === undefined) return selection;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const model = provider === undefined ? undefined : modelOf(provider, selection.model);
  if (model === undefined) return selection;
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  const options = selection.options.filter((option) => {
    const descriptor = descriptors.find((entry) => entry.id === option.id);
    if (descriptor === undefined) return false;
    return descriptor.type === "boolean"
      ? typeof option.value === "boolean"
      : descriptor.options.some((choice) => choice.id === option.value);
  });
  const { options: _dropped, ...rest } = selection;
  return options.length === 0 ? rest : { ...rest, options };
}
