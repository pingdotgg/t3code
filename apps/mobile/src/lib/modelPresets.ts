import { EnvironmentId, ModelSelection } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { ModelOption } from "./modelOptions";
import { resolveProviderOptionDescriptors } from "./providerOptions";

export type ModelPreset = {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly selection: ModelSelection;
  readonly label?: string;
};

export const MAX_MODEL_PRESETS = 7;
export const SUGGESTED_MODEL_PRESETS = 5;

const PresetSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  environmentId: EnvironmentId,
  selection: ModelSelection,
  label: Schema.optional(Schema.String),
});
const decodePreset = Schema.decodeUnknownOption(PresetSchema);

export function sanitizeModelPresets(value: unknown): ReadonlyArray<ModelPreset> | undefined {
  if (!Array.isArray(value)) return undefined;
  const counts = new Map<string, number>();
  const ids = new Set<string>();
  const presets: ModelPreset[] = [];
  for (const entry of value) {
    const decoded = decodePreset(entry);
    if (decoded._tag === "None") continue;
    const preset = decoded.value;
    const key = JSON.stringify([preset.environmentId, preset.id]);
    const count = counts.get(preset.environmentId) ?? 0;
    if (!preset.id.trim() || ids.has(key) || count >= MAX_MODEL_PRESETS) continue;
    ids.add(key);
    counts.set(preset.environmentId, count + 1);
    presets.push(preset);
  }
  return presets;
}

function reasoningDescriptor(option: ModelOption, selection: ModelSelection) {
  return resolveProviderOptionDescriptors({
    capabilities: option.capabilities,
    selections: selection.options,
  }).find(
    (descriptor) =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" ||
        descriptor.id === "reasoningEffort" ||
        descriptor.id === "effort"),
  );
}

export function resolveModelPreset(
  preset: ModelPreset,
  options: ReadonlyArray<ModelOption>,
): ModelOption | null {
  const option = options.find(
    (candidate) =>
      candidate.selection.instanceId === preset.selection.instanceId &&
      candidate.selection.model === preset.selection.model &&
      !candidate.isUnavailable,
  );
  if (!option) return null;
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: option.capabilities,
    selections: preset.selection.options,
  });
  const seen = new Set<string>();
  for (const saved of preset.selection.options ?? []) {
    const descriptor = descriptors.find((candidate) => candidate.id === saved.id);
    if (
      seen.has(saved.id) ||
      !descriptor ||
      (descriptor.type === "boolean"
        ? typeof saved.value !== "boolean"
        : typeof saved.value !== "string" ||
          !descriptor.options.some((choice) => choice.id === saved.value) ||
          descriptor.promptInjectedValues?.includes(saved.value))
    )
      return null;
    seen.add(saved.id);
  }
  return option;
}

export function modelPresetEffortChoices(
  option: ModelOption,
): ReadonlyArray<{ readonly label: string; readonly selection: ModelSelection }> {
  const descriptor = reasoningDescriptor(option, option.selection);
  if (!descriptor || descriptor.type !== "select" || descriptor.options.length === 0) {
    return [{ label: "", selection: option.selection }];
  }
  return descriptor.options
    .filter((choice) => !descriptor.promptInjectedValues?.includes(choice.id))
    .map((choice) => ({
      label: choice.label,
      selection: {
        ...option.selection,
        options: [
          ...(option.selection.options ?? []).filter((item) => item.id !== descriptor.id),
          { id: descriptor.id, value: choice.id },
        ],
      },
    }));
}

export function describeModelPresetEffort(option: ModelOption, selection: ModelSelection): string {
  const descriptor = reasoningDescriptor(option, selection);
  if (!descriptor || descriptor.type !== "select") return "";
  const selected =
    selection.options?.find((item) => item.id === descriptor.id)?.value ?? descriptor.currentValue;
  return descriptor.options.find((choice) => choice.id === selected)?.label ?? "";
}
