// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ModelCapabilities } from "@t3tools/contracts/model";
import { getProviderOptionDescriptors } from "@t3tools/shared/model";
import {
  getDescriptorStringValue,
  getPromptControlledTraits,
  getTraitSelectChange,
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "./modelTraits.ts";
import { resolveThreadRequest, type ThreadListStatusInput } from "./state/threadStatus.ts";

export function cycleModel<T extends { selection: Pick<ModelSelection, "instanceId" | "model"> }>(
  options: readonly T[],
  current: Pick<ModelSelection, "instanceId" | "model">,
  favorites: readonly { provider: string; model: string }[] | null | undefined,
  direction: 1 | -1,
): T | null {
  const starred = new Set(
    favorites?.filter((f) => f.provider === current.instanceId).map((f) => f.model),
  );
  const available = options.filter((o) => o.selection.instanceId === current.instanceId);
  const ordered = [
    ...available.filter((o) => starred.has(o.selection.model)),
    ...available.filter((o) => !starred.has(o.selection.model)),
  ];
  const index = ordered.findIndex((o) => o.selection.model === current.model);
  if (ordered.length === 0 || (ordered.length === 1 && index === 0)) return null;
  return (
    ordered[
      index < 0
        ? direction === 1
          ? 0
          : ordered.length - 1
        : (index + direction + ordered.length) % ordered.length
    ] ?? null
  );
}

export function cycleEffort(
  selection: ModelSelection,
  capabilities: ModelCapabilities | null,
  prompt: string,
  reported?: ModelSelection | null,
) {
  if (!capabilities) return null;
  const descriptors = getProviderOptionDescriptors({
    caps: capabilities,
    selections: selection.options,
  });
  const change = stepReasoningTraits(
    { ...getPromptControlledTraits(descriptors, prompt), descriptors },
    { selection, prompt, direction: 1, reportedModelSelection: reported },
  );
  return change
    ? { selection: { ...selection, options: change.modelOptions }, prompt: change.prompt }
    : null;
}

export function stepReasoningTraits(
  selected: Parameters<typeof getTraitSelectChange>[0],
  input: {
    selection: ModelSelection;
    reportedModelSelection: ModelSelection | null | undefined;
    prompt: string;
    direction: 1 | -1;
  },
) {
  if (selected.ultrathinkInBodyText) return null;
  const descriptor = selected.descriptors.find(isReasoningSelect);
  const choices = descriptor ? selectableProviderOptionChoices(descriptor) : [];
  if (!descriptor || choices.length < 2) return null;
  const isPrimary = descriptor.id === selected.primarySelectDescriptor?.id;
  const current =
    isPrimary && selected.ultrathinkPromptControlled
      ? "ultrathink"
      : getDescriptorStringValue(descriptor, input.selection, input.reportedModelSelection);
  // Walk the full catalog order so a typed Ultrathink keeps its place, then land on a pickable level.
  const ordered = input.direction > 0 ? descriptor.options : [...descriptor.options].reverse();
  const position =
    [current, getDescriptorStringValue(descriptor)]
      .map((value) => ordered.findIndex((option) => option.id === value))
      .find((index) => index >= 0) ?? -1;
  const next = [...ordered.slice(position + 1), ...ordered.slice(0, Math.max(position, 0))].find(
    (option) => choices.includes(option),
  );
  const change = next && getTraitSelectChange(selected, descriptor, input.prompt, next.id);
  return change?.modelOptions ? { prompt: change.prompt, modelOptions: change.modelOptions } : null;
}

export function nextAttentionThread<
  T extends ThreadListStatusInput & { archivedAt?: string | null },
>(threads: readonly T[], currentKey: string | null, key: (thread: T) => string): T | null {
  const current = threads.findIndex((t) => key(t) === currentKey);
  for (let offset = 1; offset <= threads.length; offset++) {
    const thread = threads[(current + offset) % threads.length];
    if (
      thread &&
      key(thread) !== currentKey &&
      !thread.archivedAt &&
      resolveThreadRequest(thread) !== null
    )
      return thread;
  }
  return null;
}
