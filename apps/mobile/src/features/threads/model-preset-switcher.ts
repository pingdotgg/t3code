import type { EnvironmentId, ModelSelection, RuntimeMode } from "@t3tools/contracts";
import {
  modelPresetEffortChoices,
  resolveModelPreset,
  SUGGESTED_MODEL_PRESETS,
  type ModelPreset,
} from "../../lib/modelPresets";
import type { ModelOption } from "../../lib/modelOptions";

export function presetSelectionKey(selection: ModelSelection): string {
  const options = [...(selection.options ?? [])]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(({ id, value }) => [id, value]);
  return JSON.stringify([selection.instanceId, selection.model, options]);
}

export function modelSupportsPresetRuntime(option: ModelOption, mode: RuntimeMode): boolean {
  const modes = option.supportedRuntimeModes;
  return !modes?.length || modes.includes(mode);
}

export function suggestedModelPresets(
  environmentId: EnvironmentId,
  current: ModelSelection,
  options: ReadonlyArray<ModelOption>,
): ReadonlyArray<ModelPreset> {
  const available = options.filter((option) => !option.isLegacy && !option.isUnavailable);
  const model = available.find(
    (option) =>
      option.selection.instanceId === current.instanceId &&
      option.selection.model === current.model,
  );
  const alternates = model ? modelPresetEffortChoices(model).map((choice) => choice.selection) : [];
  const providerDefaults = new Map<ModelOption["providerKey"], ModelSelection>();
  for (const option of available) {
    if (option.isDefault || !providerDefaults.has(option.providerKey)) {
      providerDefaults.set(option.providerKey, option.selection);
    }
  }
  const candidates = [
    current,
    ...alternates
      .filter((choice) => presetSelectionKey(choice) !== presetSelectionKey(current))
      .slice(0, 1),
    ...providerDefaults.values(),
    ...available.map((option) => option.selection),
    ...alternates,
  ];
  const presets = new Map<string, ModelPreset>();
  for (const selection of candidates) {
    const id = presetSelectionKey(selection);
    const preset = { id, environmentId, selection };
    if (!presets.has(id) && resolveModelPreset(preset, available)) {
      presets.set(id, preset);
      if (presets.size === SUGGESTED_MODEL_PRESETS) break;
    }
  }
  return [...presets.values()];
}

export function presetStopForPosition(
  x: number,
  width: number,
  count: number,
  thumb: number,
): number {
  "worklet";
  if (count < 2 || width <= thumb) return 0;
  const progress = Math.max(0, Math.min(1, (x - thumb / 2) / (width - thumb)));
  return Math.round(progress * (count - 1));
}
