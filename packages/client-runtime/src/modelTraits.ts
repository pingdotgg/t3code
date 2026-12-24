import type { ProviderOptionChoice, ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { EffortDisplay } from "@t3tools/contracts/settings";
import {
  buildProviderOptionSelectionsFromDescriptors,
  DEFAULT_VARIANT_CHOICE_ID,
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
  isClaudeUltrathinkPrompt,
} from "@t3tools/shared/model";
import { REASONING_EFFORT_OPTION_IDS } from "./state/threadExecution.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export { selectableProviderOptionChoices } from "@t3tools/shared/model";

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
  return descriptors.map((descriptor) =>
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

/** Custom model presets store translated labels. Providers can also give a named tier their own id. */
export function serviceTierSpeed(
  option: ProviderOptionChoice | undefined,
): "fast" | "ultrafast" | null {
  if (!option || option.id === "default") return null;
  if (option.id === "ultrafast") return "ultrafast";
  if (option.id === "fast" || option.id === "priority") return "fast";
  return option.label === "Fast" ? "fast" : option.label === "Ultrafast" ? "ultrafast" : null;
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

/**
 * The composer's traits text with reasoning effort as bars when the setting asks for them.
 * `label` keeps the full wording for accessibility; `text` leaves out what the bars show.
 */
export function buildEffortTriggerDisplay(
  input: Parameters<typeof buildTraitsTriggerDisplay>[0],
  effortDisplay: EffortDisplay,
  resolve: M = mSource,
): { label: string; text: string; bars: { count: number; filled: number } | null } {
  const { label } = buildTraitsTriggerDisplay(input, resolve);
  const reasoning =
    effortDisplay === "bars" ? input.descriptors.find(isReasoningSelect) : undefined;
  const glyph = reasoning
    ? resolveEffortGlyph(
        reasoning,
        input.ultrathinkPromptControlled && reasoning.id === input.primarySelectDescriptorId
          ? "ultrathink"
          : getDescriptorStringValue(reasoning, input.modelSelection, input.reportedModelSelection),
      )
    : null;
  // Named levels such as Max or Ultracode always show their name.
  if (!reasoning || !glyph || glyph.special !== null) return { label, text: label, bars: null };
  const rest = buildTraitsTriggerDisplay(
    { ...input, descriptors: input.descriptors.filter(({ id }) => id !== reasoning.id) },
    resolve,
  );
  return { label, text: rest.label, bars: { count: glyph.count, filled: glyph.filled } };
}

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;

// Older servers offer Ultracode as a level. It changes the workflow, so it keeps its name.
// Max and Ultra sit above the bar scale. Default and Auto leave the level to the agent.
const NAMED_LEVELS = new Set([
  "ultracode",
  "max",
  "default",
  "auto",
  DEFAULT_VARIANT_CHOICE_ID,
  "ultra",
  "persistent",
]);
const OFF_LEVELS = new Set(["off", "none"]);
// More bars than this no longer fit the glyph's height in whole pixels.
const MAX_BARS = 7;

/**
 * Maps a reasoning select to bars: one per ordinary level, filled up to the current one, with an
 * off level as none filled. Max, Default, Auto, Ultra, prompt-injected and workflow levels keep their names.
 */
export function resolveEffortGlyph(descriptor: SelectDescriptor, current: string | null) {
  const special = new Set([...(descriptor.promptInjectedValues ?? []), ...NAMED_LEVELS]);
  const listed = descriptor.options.filter((option) => !special.has(option.id));
  if (listed.length < 2 || listed.length > MAX_BARS || current === null) return null;
  // ACP agents may list levels high to low; an off level last marks that order.
  const levels = OFF_LEVELS.has(listed.at(-1)!.id) ? [...listed].reverse() : listed;
  const startsAtOff = OFF_LEVELS.has(levels[0]!.id);
  const count = startsAtOff ? levels.length - 1 : levels.length;
  if (special.has(current)) {
    const label = descriptor.options.find((option) => option.id === current)?.label ?? current;
    return { count, filled: count, special: label, label };
  }
  const index = levels.findIndex((option) => option.id === current);
  if (index < 0) return null;
  return {
    count,
    filled: startsAtOff ? index : index + 1,
    special: null,
    label: levels[index]!.label,
  };
}

/** Bar heights that rise by one whole-pixel step, from about half height up to `maxBar`. */
export function effortBarHeights(count: number, maxBar: number): number[] {
  // Rounding each bar separately mixes 1px and 2px steps, so round the step once.
  const step = Math.max(1, Math.round(maxBar / 2 / Math.max(count - 1, 1)));
  return Array.from({ length: count }, (_, index) => maxBar - (count - 1 - index) * step);
}
