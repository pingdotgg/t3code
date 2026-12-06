import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId, ModelSelection, RuntimeMode } from "@t3tools/contracts";
import {
  modelPresetEffortChoices,
  presetSelectionKey,
  resolveModelPreset,
  SUGGESTED_MODEL_PRESETS,
  type ModelPreset,
} from "../../lib/modelPresets";
import type { ModelOption } from "../../lib/modelOptions";
import { themeAccentWithContrast, type MobileThemeVariables } from "../../lib/mobileTheme";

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

export type ModelBrand = "openai" | "anthropic" | "google";

const MODEL_FAMILIES = [
  { pattern: /gemini/, brand: "google", color: "#34a853" },
  { pattern: /claude|opus|sonnet|haiku|fable/, brand: "anthropic", color: "#d97757" },
  { pattern: /gpt|codex|^o\d/, brand: "openai", color: "#3b82f6" },
] as const;
const DRIVER_BRANDS: Record<string, ModelBrand> = { codex: "openai", claudeAgent: "anthropic" };

/** The company behind a model, from its name first so GPT on Cursor still reads as OpenAI. */
export function modelBrand(model: string, driver: string | undefined): ModelBrand | undefined {
  const slug = model.toLowerCase();
  return (
    MODEL_FAMILIES.find((family) => family.pattern.test(slug))?.brand ??
    (driver ? DRIVER_BRANDS[driver] : undefined)
  );
}

export function modelFamilyAccent(model: string, driver: string | undefined): string | undefined {
  const brand = modelBrand(model, driver);
  return MODEL_FAMILIES.find((family) => family.brand === brand)?.color;
}

/** The color a model wears across the app: its family's, else its provider instance's. */
export function modelAccentColor(
  model: string,
  driver: string | undefined,
  providerAccentColor: string | undefined,
): string | undefined {
  return modelFamilyAccent(model, driver) ?? normalizeProviderAccentColor(providerAccentColor);
}

/**
 * A model color shifted only as far as it must to stay visible on the theme's surfaces: 4.5:1 for
 * text, 3:1 for indicators like the live dots.
 */
export function readableModelAccent(
  color: string,
  theme: MobileThemeVariables,
  minimum = 4.5,
): string {
  return themeAccentWithContrast(
    color,
    [
      theme["--color-thread-canvas"],
      theme["--color-card"],
      theme["--color-card-alt"],
      theme["--color-grouped-card"],
      theme["--color-thread-selected"],
      theme["--color-drawer"],
    ],
    minimum,
  );
}
