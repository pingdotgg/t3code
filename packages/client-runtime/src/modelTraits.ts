import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
  getReportedOptionValue,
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

export function replaceDescriptorCurrentValue(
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

/** On/off options as the session runs them, for display only. A pick is built from the originals. */
export function withReportedToggles<Descriptor extends ProviderOptionDescriptor>(
  descriptors: ReadonlyArray<Descriptor>,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): ReadonlyArray<Descriptor> {
  return descriptors.map((descriptor) => {
    const reported = getReportedOptionValue(descriptor.id, selection, reportedSelection);
    return descriptor.type === "boolean" && typeof reported === "boolean"
      ? { ...descriptor, currentValue: reported }
      : descriptor;
  });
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

/**
 * A pick saves every option at its catalog value. Options the user never set but the session
 * reports are left out, or the pick would also move them off what the session runs with.
 */
export function withoutReportedOptions(
  options: ReadonlyArray<ProviderOptionSelection>,
  pickedId: string,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): ReadonlyArray<ProviderOptionSelection> {
  return options.filter(
    ({ id }) =>
      id === pickedId || getReportedOptionValue(id, selection, reportedSelection) === undefined,
  );
}

export function getTraitSelectChange(
  selected: ReturnType<typeof getPromptControlledTraits> & {
    descriptors: ReadonlyArray<ProviderOptionDescriptor>;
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
    modelOptions: buildProviderOptionSelectionsFromDescriptors(
      replaceDescriptorCurrentValue(selected.descriptors, descriptor.id, value),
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
  const shownDescriptors = withReportedToggles(
    input.descriptors,
    input.modelSelection,
    input.reportedModelSelection,
  );
  for (const descriptor of shownDescriptors) {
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
      const currentValue = getProviderOptionCurrentValue(
        descriptor,
        input.modelSelection,
        input.reportedModelSelection,
      );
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
          ? descriptor.currentValue === true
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
