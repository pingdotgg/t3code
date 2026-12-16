import {
  getPromptControlledTraits,
  getTraitSelectChange,
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type {
  ModelCapabilities,
  ModelSelection,
  ProviderInstanceId,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  ServerProviderModel,
} from "@t3tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  withImplicitFastModeDefault,
} from "@t3tools/shared/model";

export function resolveProviderOptionDescriptors(input: {
  readonly capabilities: ModelCapabilities | null | undefined;
  readonly selections: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): ReadonlyArray<ProviderOptionDescriptor> {
  if (!input.capabilities) {
    return [];
  }
  return getProviderOptionDescriptors({
    caps: input.capabilities,
    selections: withImplicitFastModeDefault(input.capabilities, input.selections),
  });
}

/** Spells out the Fast off the picker shows, or a provider such as Cursor applies its own default. */
export function withImplicitFastModeSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "capabilities">>;
  }>,
): ModelSelection {
  const capabilities = providers
    .find((provider) => provider.instanceId === selection.instanceId)
    ?.models.find((model) => model.slug === selection.model)?.capabilities;
  const options = capabilities
    ? withImplicitFastModeDefault(capabilities, selection.options)
    : selection.options;
  return options === selection.options ? selection : { ...selection, options };
}

export function applyProviderOptionSelection(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  change: ProviderOptionSelection,
): ReadonlyArray<ProviderOptionSelection> | null {
  const descriptor = descriptors.find((candidate) => candidate.id === change.id);
  if (!descriptor) {
    return null;
  }
  if (
    (descriptor.type === "boolean" && typeof change.value !== "boolean") ||
    (descriptor.type === "select" &&
      (typeof change.value !== "string" ||
        !descriptor.options.some((option) => option.id === change.value)))
  ) {
    return null;
  }

  const nextDescriptors = descriptors.map((candidate) =>
    candidate.id === descriptor.id
      ? {
          ...candidate,
          currentValue: change.value,
        }
      : candidate,
  ) as ReadonlyArray<ProviderOptionDescriptor>;

  return buildProviderOptionSelectionsFromDescriptors(nextDescriptors) ?? [];
}

export type ResolvedReasoningEffort = NonNullable<ReturnType<typeof resolveReasoningEffortOption>>;

export function resolveReasoningEffortOption(input: {
  readonly capabilities: ModelCapabilities | null | undefined;
  readonly selection: ModelSelection | null | undefined;
  readonly reportedSelection?: ModelSelection | null | undefined;
  readonly prompt: string;
}) {
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: input.capabilities,
    selections: input.selection?.options,
  });
  const descriptor = descriptors.find(isReasoningSelect);
  if (!descriptor) return null;
  const choices = selectableProviderOptionChoices(descriptor);
  if (choices.length === 0) return null;
  const promptTraits = getPromptControlledTraits(descriptors, input.prompt);
  const isPrimary = descriptor.id === promptTraits.primarySelectDescriptor?.id;
  const ultrathinkControlled = isPrimary && promptTraits.ultrathinkPromptControlled;
  const rawCurrentValue = ultrathinkControlled
    ? "ultrathink"
    : getProviderOptionCurrentValue(descriptor, input.selection, input.reportedSelection);
  const currentValue = typeof rawCurrentValue === "string" ? rawCurrentValue : undefined;
  return {
    descriptor,
    choices,
    currentValue,
    label: ultrathinkControlled
      ? (descriptor.options.find((option) => option.id === "ultrathink")?.label ?? descriptor.label)
      : (getProviderOptionCurrentLabel(descriptor, input.selection, input.reportedSelection) ??
        descriptor.label),
    ultrathinkInBodyText: isPrimary && promptTraits.ultrathinkInBodyText,
    select: (choiceId: string) => {
      if (choiceId === currentValue || !choices.some((choice) => choice.id === choiceId)) {
        return null;
      }
      return getTraitSelectChange(
        { ...promptTraits, descriptors },
        descriptor,
        input.prompt,
        choiceId,
      );
    },
  };
}
