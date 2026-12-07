import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { ModelOption } from "../../lib/modelOptions";
import { getMobileThemeVariables, themeColorContrastRatio } from "../../lib/mobileTheme";
import { presetSelectionKey } from "../../lib/modelPresets";
import {
  modelAccentColor,
  modelBrand,
  modelFamilyAccent,
  modelSupportsPresetRuntime,
  presetStopForPosition,
  readableModelAccent,
  suggestedModelPresets,
} from "./model-preset-switcher";

function model(instance: string, slug: string): ModelOption {
  return {
    key: `${instance}:${slug}`,
    label: slug,
    slug,
    subtitle: "",
    providerKey: instance,
    providerLabel: instance,
    providerDriver: instance,
    isDefault: false,
    isLegacy: false,
    capabilities: null,
    selection: { instanceId: ProviderInstanceId.make(instance), model: slug },
  };
}

describe("model preset switcher", () => {
  it("uses the centers of the end stops as its drag bounds", () => {
    expect(
      [-25, 16, 116, 216, 316, 416, 600].map((x) => presetStopForPosition(x, 432, 5, 32)),
    ).toEqual([0, 0, 1, 2, 3, 4, 4]);
    expect(presetStopForPosition(100, 200, 1, 32)).toBe(0);
    expect(presetStopForPosition(0, 0, 5, 32)).toBe(0);
  });

  it("puts the current and alternate providers first without suggesting missing models", () => {
    const first = model("codex", "old");
    const current = model("codex", "current");
    const secondProvider = model("claude", "default");
    const rest = [2, 3, 4, 5, 6].map((value) => model("codex", `choice-${value}`));
    const presets = suggestedModelPresets(EnvironmentId.make("mac"), current.selection, [
      { ...first, isUnavailable: true },
      current,
      ...rest,
      secondProvider,
    ]);
    expect(presets).toHaveLength(5);
    expect(presets.slice(0, 2).map(({ selection }) => selection)).toEqual([
      current.selection,
      secondProvider.selection,
    ]);
  });

  it("recognizes implicit defaults without erasing distinct choices or provider instances", () => {
    const base = model("codex", "model");
    const option: ModelOption = {
      ...base,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            type: "select",
            role: "reasoning",
            label: "Effort",
            options: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
            ],
          },
          { id: "fastMode", type: "boolean", label: "Fast", currentValue: true },
        ],
      },
    };
    const { selection } = option;
    const defaults = {
      ...selection,
      options: [
        { id: "fastMode", value: false },
        { id: "effort", value: "medium" },
      ],
    };
    expect(presetSelectionKey(defaults, option)).toBe(presetSelectionKey(selection, option));
    expect(
      presetSelectionKey({ ...defaults, options: [{ id: "fastMode", value: true }] }, option),
    ).not.toBe(presetSelectionKey(selection, option));
    expect(
      presetSelectionKey({ ...defaults, options: [{ id: "effort", value: "high" }] }, option),
    ).not.toBe(presetSelectionKey(selection, option));

    const reported = { ...selection, options: [{ id: "effort", value: "high" }] };
    expect(presetSelectionKey(selection, option, reported)).toBe(
      presetSelectionKey(reported, option),
    );
    expect(presetSelectionKey(selection, option, reported)).not.toBe(
      presetSelectionKey(defaults, option),
    );
    expect(presetSelectionKey(defaults)).not.toBe(presetSelectionKey(selection));

    const extraInstance = model("codex-work", "model");
    const presets = suggestedModelPresets(EnvironmentId.make("mac"), defaults, [
      option,
      { ...option, ...extraInstance, providerDriver: "codex" },
    ]);
    expect(presets.map(({ selection }) => selection)).toEqual([
      defaults,
      {
        ...selection,
        options: [
          { id: "fastMode", value: false },
          { id: "effort", value: "low" },
        ],
      },
      extraInstance.selection,
      {
        ...selection,
        options: [
          { id: "fastMode", value: false },
          { id: "effort", value: "high" },
        ],
      },
    ]);

    const stale = { ...selection, options: [{ id: "removed", value: true }] };
    expect(
      suggestedModelPresets(EnvironmentId.make("mac"), stale, [option]).map(
        ({ selection }) => selection,
      ),
    ).toEqual([
      { ...selection, options: [{ id: "effort", value: "low" }] },
      selection,
      { ...selection, options: [{ id: "effort", value: "high" }] },
    ]);
  });

  it("recognizes the same options in another order and rejects an incompatible runtime", () => {
    const option = model("codex", "model");
    const options = [
      { id: "effort", value: "high" },
      { id: "fast", value: false },
    ];
    expect(presetSelectionKey({ ...option.selection, options })).toBe(
      presetSelectionKey({ ...option.selection, options: [...options].reverse() }),
    );
    expect(
      modelSupportsPresetRuntime(
        { ...option, supportedRuntimeModes: ["approval-required"] },
        "full-access",
      ),
    ).toBe(false);
  });

  it("colors the rail by model family, whichever provider runs it", () => {
    expect(modelFamilyAccent("gpt-5.5", "cursor")).toBe("#3b82f6");
    expect(modelFamilyAccent("claude-opus-5-5", "antigravity")).toBe("#d97757");
    expect(modelFamilyAccent("gemini-3.8-flash", "antigravity")).toBe("#34a853");
    expect(modelFamilyAccent("default", "codex")).toBe("#3b82f6");
    expect(modelFamilyAccent("grok-4.7", "grok")).toBeUndefined();
  });

  it("names the company behind a model for its logo", () => {
    expect(modelBrand("gpt-6.2-sol", "codex")).toBe("openai");
    expect(modelBrand("gpt-5.5", "cursor")).toBe("openai");
    expect(modelBrand("claude-fable-5-2", "claudeAgent")).toBe("anthropic");
    expect(modelBrand("gemini-4-neon", "antigravity")).toBe("google");
    expect(modelBrand("default", "claudeAgent")).toBe("anthropic");
    expect(modelBrand("grok-4.7", "grok")).toBeUndefined();
  });
});

describe("modelAccentColor", () => {
  it("colors a model by its family, then its provider instance, then not at all", () => {
    expect(modelAccentColor("gemini-3.8-flash", "antigravity", "#ff00ff")).toBe("#34a853");
    expect(modelAccentColor("claude-opus-5-5", "claudeAgent", undefined)).toBe("#d97757");
    expect(modelAccentColor("gpt-6.1", "codex", undefined)).toBe("#3b82f6");
    expect(modelAccentColor("grok-4.7", "grok", " #12AB34 ")).toBe("#12AB34");
    expect(modelAccentColor("grok-4.7", "grok", "teal")).toBeUndefined();
    expect(modelAccentColor("grok-4.7", "grok", undefined)).toBeUndefined();
  });
});

describe("readableModelAccent", () => {
  it("keeps a model color in dark mode and darkens it just enough to read in light mode", () => {
    const dark = getMobileThemeVariables("t3-code", "dark");
    const light = getMobileThemeVariables("t3-code", "light");
    expect(readableModelAccent("#34a853", dark)).toBe("#34a853");
    const onLight = readableModelAccent("#34a853", light);
    expect(onLight).not.toBe("#34a853");
    expect(themeColorContrastRatio(onLight, light["--color-thread-canvas"])).toBeGreaterThanOrEqual(
      4.5,
    );
  });
});
