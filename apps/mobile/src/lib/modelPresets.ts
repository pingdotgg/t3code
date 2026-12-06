import { EnvironmentId, ModelSelection } from "@t3tools/contracts";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import * as Schema from "effect/Schema";
import type { ModelOption } from "./modelOptions";
import { resolveProviderOptionDescriptors } from "./providerOptions";

export type ModelPreset = {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly selection: ModelSelection;
  readonly label?: string;
  readonly isDefault?: boolean;
};

export const MAX_MODEL_PRESETS = 7;
export const SUGGESTED_MODEL_PRESETS = 5;

const PresetSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  environmentId: EnvironmentId,
  selection: ModelSelection,
  label: Schema.optional(Schema.String),
  isDefault: Schema.optional(Schema.Boolean),
});
const decodePreset = Schema.decodeUnknownOption(PresetSchema);

export function sanitizeModelPresets(value: unknown): ReadonlyArray<ModelPreset> | undefined {
  if (!Array.isArray(value)) return undefined;
  const counts = new Map<string, number>();
  const ids = new Set<string>();
  const defaults = new Set<string>();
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
    if (preset.isDefault && !defaults.has(preset.environmentId)) {
      defaults.add(preset.environmentId);
      presets.push(preset);
    } else if (preset.isDefault !== undefined) {
      const { isDefault: _, ...rest } = preset;
      presets.push(rest);
    } else {
      presets.push(preset);
    }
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

function matchesModel(option: ModelOption, selection: ModelSelection): boolean {
  return (
    option.selection.instanceId === selection.instanceId &&
    option.selection.model === selection.model
  );
}

function validPresetDescriptors(option: ModelOption, selection: ModelSelection) {
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: option.capabilities,
    selections: selection.options,
  });
  const seen = new Set<string>();
  for (const saved of selection.options ?? []) {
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
  return descriptors;
}

export function resolveModelPreset(
  preset: ModelPreset,
  options: ReadonlyArray<ModelOption>,
): ModelOption | null {
  const option = options.find(
    (candidate) => !candidate.isUnavailable && matchesModel(candidate, preset.selection),
  );
  return option && validPresetDescriptors(option, preset.selection) ? option : null;
}

export function presetSelectionKey(
  selection: ModelSelection,
  option?: ModelOption | null,
  reportedSelection?: ModelSelection | null,
): string {
  const descriptors =
    option && matchesModel(option, selection) ? validPresetDescriptors(option, selection) : null;
  const options = descriptors
    ? descriptors.flatMap((descriptor) => {
        const value = getProviderOptionCurrentValue(descriptor, selection, reportedSelection);
        return value === undefined ? [] : [{ id: descriptor.id, value }];
      })
    : [...(selection.options ?? [])];
  return JSON.stringify([
    selection.instanceId,
    selection.model,
    options
      .sort((left, right) => left.id.localeCompare(right.id))
      .map(({ id, value }) => [id, value]),
  ]);
}

export function modelPresetEffortChoices(
  option: ModelOption,
  selection = option.selection,
): ReadonlyArray<{ readonly label: string; readonly selection: ModelSelection }> {
  const descriptor = reasoningDescriptor(option, selection);
  if (!descriptor || descriptor.type !== "select") {
    return [{ label: "", selection }];
  }
  const choices = descriptor.options.filter(
    (choice) => !descriptor.promptInjectedValues?.includes(choice.id),
  );
  if (choices.length === 0) return [{ label: "", selection }];
  return choices.map((choice) => ({
    label: choice.label,
    selection: {
      ...selection,
      options: [
        ...(selection.options ?? []).filter((item) => item.id !== descriptor.id),
        { id: descriptor.id, value: choice.id },
      ],
    },
  }));
}

export function describeModelPresetEffort(
  option: ModelOption,
  selection: ModelSelection,
  reportedSelection?: ModelSelection | null,
): string {
  const descriptor = reasoningDescriptor(option, selection);
  if (!descriptor || descriptor.type !== "select") return "";
  const selected = getProviderOptionCurrentValue(descriptor, selection, reportedSelection);
  return descriptor.options.find((choice) => choice.id === selected)?.label ?? "";
}
