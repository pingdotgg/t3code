import { createModelCapabilities } from "@t3tools/shared/model";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  acpProviderOptionDescriptors,
  flattenSelectChoices,
} from "@t3tools/provider-acp/server/sessionConfig";

type SelectConfigOption = Extract<EffectAcpSchema.SessionConfigOption, { readonly type: "select" }>;

/** Live and resumed observations omit `currentValue` on selects until an authoritative default is known. */
export type AntigravityObservedConfigOption =
  | (Omit<SelectConfigOption, "currentValue"> & {
      readonly currentValue?: string | undefined;
    })
  | Exclude<EffectAcpSchema.SessionConfigOption, { readonly type: "select" }>;

/** Options each model reported when selected; `[]` means it reported none. */
export type AntigravityModelConfigOptions = ReadonlyMap<
  string,
  ReadonlyArray<AntigravityObservedConfigOption>
>;

const EMPTY_ANTIGRAVITY_MODEL_CAPABILITIES = createModelCapabilities({
  optionDescriptors: [],
});

const EXCLUDED_MODEL_CONFIG_CATEGORIES = new Set(["model", "mode", "collaboration_mode"]);

export function antigravityModelConfigOptions(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  return (configOptions ?? []).filter(
    (option) =>
      option.id !== "model" &&
      option.id !== "mode" &&
      (option.category == null || !EXCLUDED_MODEL_CONFIG_CATEGORIES.has(option.category)),
  );
}

export function antigravityModelCapabilities(
  configOptions: ReadonlyArray<AntigravityObservedConfigOption> | undefined,
) {
  if (!configOptions?.length) return EMPTY_ANTIGRAVITY_MODEL_CAPABILITIES;
  const optionDescriptors = acpProviderOptionDescriptors({
    configOptions,
    modeState: undefined,
  });
  return optionDescriptors.length > 0
    ? createModelCapabilities({ optionDescriptors })
    : EMPTY_ANTIGRAVITY_MODEL_CAPABILITIES;
}

function mergeLiveOption(
  prior: AntigravityObservedConfigOption | undefined,
  option: EffectAcpSchema.SessionConfigOption,
): AntigravityObservedConfigOption {
  if (option.type === "select") {
    if (prior?.type === "select" && prior.currentValue !== undefined) {
      const offered = flattenSelectChoices(option.options).some(
        (choice) => choice.value === prior.currentValue,
      );
      return offered ? { ...option, currentValue: prior.currentValue } : option;
    }
    // A live session's value is the thread's choice, not the model's default.
    const { currentValue: _selected, ...withoutDefault } = option;
    return withoutDefault;
  }
  if (prior?.type === "boolean" && option.type === "boolean") {
    return { ...option, currentValue: prior.currentValue };
  }
  return option;
}

export function antigravityProbeModelSequence(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
): ReadonlyArray<string> {
  const model = configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  if (model?.type !== "select" || !model.currentValue) return [];
  const current = model.currentValue;
  const others = [
    ...new Set(flattenSelectChoices(model.options).map((choice) => choice.value)),
  ].filter((value) => value.trim() && value !== current);
  return others.length > 0 ? [...others, current] : [];
}

export function mergeLiveAntigravityModelConfigOptions(
  existing: ReadonlyArray<AntigravityObservedConfigOption> | undefined,
  next: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
): ReadonlyArray<AntigravityObservedConfigOption> {
  if (next.length === 0) return [];
  return next.map((option) =>
    mergeLiveOption(
      existing?.find((item) => item.id === option.id && item.type === option.type),
      option,
    ),
  );
}
