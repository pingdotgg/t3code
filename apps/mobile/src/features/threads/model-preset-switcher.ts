import type { EnvironmentId, ModelSelection, RuntimeMode } from "@t3tools/contracts";
import {
  modelPresetEffortChoices,
  presetSelectionKey,
  resolveModelPreset,
  SUGGESTED_MODEL_PRESETS,
  type ModelPreset,
} from "../../lib/modelPresets";
import type { ModelOption } from "../../lib/modelOptions";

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
  const currentPreset = { id: presetSelectionKey(current), environmentId, selection: current };
  const currentModel = resolveModelPreset(currentPreset, available);
  const model =
    currentModel ??
    available.find(
      (option) =>
        option.selection.instanceId === current.instanceId &&
        option.selection.model === current.model,
    );
  const baseSelection = currentModel ? current : (model?.selection ?? current);
  const baseKey = presetSelectionKey(baseSelection, model);
  const alternates = model
    ? modelPresetEffortChoices(model, baseSelection)
        .map((choice) => choice.selection)
        .filter((choice) => presetSelectionKey(choice, model) !== baseKey)
    : [];
  const providerDefaults = new Map<ModelOption["providerKey"], ModelSelection>();
  for (const option of available) {
    if (option.isDefault || !providerDefaults.has(option.providerKey)) {
      providerDefaults.set(option.providerKey, option.selection);
    }
  }
  const candidates = [
    current,
    ...alternates.slice(0, 1),
    ...providerDefaults.values(),
    ...available.map((option) => option.selection),
    ...alternates,
  ];
  const presets = new Map<string, ModelPreset>();
  for (const selection of candidates) {
    const id = presetSelectionKey(selection);
    const preset = { id, environmentId, selection };
    const option = resolveModelPreset(preset, available);
    if (!option) continue;
    const key = presetSelectionKey(selection, option);
    if (!presets.has(key)) {
      presets.set(key, preset);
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
