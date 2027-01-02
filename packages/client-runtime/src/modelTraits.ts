import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
  isClaudeUltrathinkPrompt,
  serviceTierSpeed,
  settleProviderOptionConflicts,
} from "@t3tools/shared/model";
import { REASONING_EFFORT_OPTION_IDS } from "./state/threadExecution.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export { selectableProviderOptionChoices, serviceTierSpeed } from "@t3tools/shared/model";

/** The model's reasoning control: a known effort id, or a select its agent marked as reasoning. */
export function isReasoningControl(descriptor: ProviderOptionDescriptor): boolean {
  return (
    (descriptor.type === "select" && descriptor.role === "reasoning") ||
    REASONING_EFFORT_OPTION_IDS.includes(descriptor.id)
  );
}

export function isReasoningSelect(
  descriptor: ProviderOptionDescriptor,
): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> {
  return descriptor.type === "select" && isReasoningControl(descriptor);
}

function replaceDescriptorCurrentValue(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  descriptorId: string,
  currentValue: string | boolean | undefined,
): ReadonlyArray<ProviderOptionDescriptor> {
  return settleProviderOptionConflicts(
    descriptors.map((descriptor) =>
      descriptor.id !== descriptorId
        ? descriptor
        : descriptor.type === "boolean"
          ? {
              ...descriptor,
              ...(typeof currentValue === "boolean" ? { currentValue } : {}),
            }
          : {
              ...descriptor,
              ...(typeof currentValue === "string" ? { currentValue } : {}),
            },
    ),
    [{ id: descriptorId }],
  );
}

/**
 * The thread's own picks with one option set, plus any option that pick moved. An option the
 * thread never picked stays unsaved: the catalog shows whichever session reported last for it.
 */
export function pickProviderOption(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  descriptorId: string,
  value: string | boolean,
): Array<ProviderOptionSelection> | undefined {
  const next = replaceDescriptorCurrentValue(descriptors, descriptorId, value);
  return buildExplicitProviderOptionSelectionsFromDescriptors(next, [
    ...(selections ?? []),
    { id: descriptorId, value },
    ...next.flatMap((descriptor, index) => {
      const moved = getProviderOptionCurrentValue(descriptor);
      return descriptor === descriptors[index] || moved === undefined
        ? []
        : [{ id: descriptor.id, value: moved }];
    }),
  ]);
}

export function getDescriptorStringValue(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> | null,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | null {
  if (!descriptor) {
    return null;
  }
  const value = getProviderOptionCurrentValue(descriptor, selection, reportedSelection);
  return typeof value === "string" ? value : null;
}

export function getPromptControlledTraits(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  prompt: string,
  allowPromptInjectedEffort = true,
) {
  const primarySelectDescriptor =
    descriptors.find((descriptor) => descriptor.type === "select") ?? null;
  const ultrathinkPromptControlled =
    allowPromptInjectedEffort &&
    (primarySelectDescriptor?.promptInjectedValues?.length ?? 0) > 0 &&
    isClaudeUltrathinkPrompt(prompt);
  const ultrathinkInBodyText =
    ultrathinkPromptControlled && isClaudeUltrathinkPrompt(prompt.replace(/^Ultrathink:\s*/i, ""));
  return { primarySelectDescriptor, ultrathinkPromptControlled, ultrathinkInBodyText };
}

export function getTraitSelectChange(
  selected: ReturnType<typeof getPromptControlledTraits> & {
    descriptors: ReadonlyArray<ProviderOptionDescriptor>;
    /** The thread's own picks the descriptors were built from. */
    selections: ReadonlyArray<ProviderOptionSelection> | null | undefined;
  },
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
  prompt: string,
  value: string,
) {
  if (!value || descriptor.promptInjectedValues?.includes(value)) return null;
  const isPrimary = descriptor.id === selected.primarySelectDescriptor?.id;
  if (isPrimary && selected.ultrathinkInBodyText) return null;
  return {
    prompt:
      isPrimary && selected.ultrathinkPromptControlled
        ? prompt.replace(/^Ultrathink:\s*/i, "")
        : prompt,
    modelOptions: pickProviderOption(
      selected.descriptors,
      selected.selections,
      descriptor.id,
      value,
    ),
  };
}

export function buildTraitsTriggerDisplay(
  input: {
    descriptors: ReadonlyArray<ProviderOptionDescriptor>;
    primarySelectDescriptorId: string | null;
    ultrathinkPromptControlled: boolean;
    modelSelection?: ModelSelection | null;
    reportedModelSelection?: ModelSelection | null | undefined;
  },
  resolve: M = mSource,
): {
  label: string;
  speedIcon: "fast" | "ultrafast" | null;
  ultracode: boolean;
} {
  let speedIcon: "fast" | "ultrafast" | null = null;
  let speedLabel: string | null = null;
  let reasoningLabelIndex = -1;
  let ultracodeLabelIndex = -1;
  const labels: Array<string> = [];
  for (const descriptor of input.descriptors) {
    if (descriptor.id === "fastMode" && descriptor.type === "boolean") {
      speedIcon = descriptor.currentValue === true ? "fast" : null;
      speedLabel = speedIcon ? "Fast" : resolve(msg({ context: "model speed tier" })`Normal`);
      continue;
    }
    if (descriptor.id === "ultracode" && descriptor.type === "boolean") {
      if (descriptor.currentValue === true) {
        ultracodeLabelIndex = labels.length;
        labels.push(descriptor.label);
      }
      continue;
    }
    if (descriptor.id === "serviceTier" && descriptor.type === "select") {
      const currentValue = getProviderOptionCurrentValue(descriptor);
      const choice = descriptor.options.find(({ id }) => id === currentValue);
      const speed = serviceTierSpeed(choice);
      if (speed || (currentValue === "default" && descriptor.options.some(serviceTierSpeed))) {
        speedIcon = speed;
        speedLabel = choice?.label ?? resolve(msg({ context: "model speed tier" })`Normal`);
        continue;
      }
    }
    const label =
      input.ultrathinkPromptControlled && descriptor.id === input.primarySelectDescriptorId
        ? "Ultrathink"
        : descriptor.type === "boolean"
          ? getProviderOptionCurrentValue(
              descriptor,
              input.modelSelection,
              input.reportedModelSelection,
            ) === true
            ? resolve(msg`${{ label: descriptor.label }} On`)
            : resolve(msg`${{ label: descriptor.label }} Off`)
          : (getProviderOptionCurrentLabel(
              descriptor,
              input.modelSelection,
              input.reportedModelSelection,
            ) ?? (descriptor.id === "thinking" ? descriptor.label : null));
    if (typeof label === "string" && label.length > 0) {
      if (reasoningLabelIndex === -1 && isReasoningSelect(descriptor)) {
        reasoningLabelIndex = labels.length;
      }
      labels.push(label);
    }
  }

  const ultracode = ultracodeLabelIndex >= 0;
  if (labels.length === 0 && speedLabel !== null) {
    return { label: speedLabel, speedIcon, ultracode };
  }
  if (speedIcon && speedLabel) {
    if (reasoningLabelIndex >= 0) {
      labels[reasoningLabelIndex] = `${labels[reasoningLabelIndex]} ${speedLabel}`;
    } else {
      labels.push(speedLabel);
    }
  }
  return { label: labels.join(" · "), speedIcon, ultracode };
}
