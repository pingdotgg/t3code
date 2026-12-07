import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import type { ModelOption } from "./modelOptions";
import {
  describeModelPresetEffort,
  modelPresetEffortChoices,
  resolveModelPreset,
  sanitizeModelPresets,
} from "./modelPresets";

const selection = { instanceId: ProviderInstanceId.make("codex"), model: "model" };
const option: ModelOption = {
  key: "codex:model",
  label: "Model",
  slug: "model",
  subtitle: "",
  providerKey: "codex",
  providerLabel: "Codex",
  providerDriver: "codex",
  isDefault: true,
  isLegacy: false,
  selection,
  capabilities: {
    optionDescriptors: [
      {
        id: "thought_level",
        role: "reasoning",
        label: "Effort",
        type: "select",
        currentValue: "low",
        options: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      },
      { id: "fastMode", label: "Fast", type: "boolean" },
    ],
  },
};
const preset = { id: "one", environmentId: EnvironmentId.make("env"), selection };

describe("model presets", () => {
  it("resolves only available exact models and valid saved options", () => {
    const saved = {
      ...preset,
      selection: {
        ...selection,
        options: [
          { id: "thought_level", value: "high" },
          { id: "fastMode", value: false },
        ],
      },
    };
    expect(resolveModelPreset(saved, [option])).toBe(option);
    expect(resolveModelPreset(saved, [{ ...option, isUnavailable: true }])).toBeNull();
    expect(
      resolveModelPreset(saved, [
        { ...option, selection: { ...selection, instanceId: ProviderInstanceId.make("other") } },
      ]),
    ).toBeNull();
    expect(
      resolveModelPreset(
        {
          ...saved,
          selection: { ...selection, options: [{ id: "thought_level", value: "removed" }] },
        },
        [option],
      ),
    ).toBeNull();
    expect(
      resolveModelPreset(
        { ...saved, selection: { ...selection, options: [{ id: "unknown", value: true }] } },
        [option],
      ),
    ).toBeNull();
    expect(
      resolveModelPreset(
        { ...saved, selection: { ...selection, options: [{ id: "fastMode", value: "yes" }] } },
        [option],
      ),
    ).toBeNull();
  });

  it("offers supported reasoning variants and describes selections", () => {
    const choices = modelPresetEffortChoices(option);
    expect(choices.map((choice) => choice.label)).toEqual(["Low", "High"]);
    expect(describeModelPresetEffort(option, choices[1]!.selection)).toBe("High");
    expect(modelPresetEffortChoices({ ...option, capabilities: null })).toEqual([
      { label: "", selection },
    ]);
    const descriptor = option.capabilities?.optionDescriptors?.[0];
    if (descriptor?.type !== "select") throw new Error("Expected an effort descriptor");
    expect(
      modelPresetEffortChoices({
        ...option,
        capabilities: {
          optionDescriptors: [{ ...descriptor, promptInjectedValues: ["low", "high"] }],
        },
      }),
    ).toEqual([{ label: "", selection }]);
  });

  it("decodes valid presets, deduplicates IDs and caps each environment independently", () => {
    const inputs = Array.from({ length: 9 }, (_, index) => ({ ...preset, id: String(index) }));
    const decoded = sanitizeModelPresets([
      null,
      { ...preset, selection: {} },
      inputs[0],
      ...inputs,
      { ...preset, environmentId: "other" },
    ]);
    expect(decoded?.map((item) => [item.environmentId, item.id])).toEqual([
      ...Array.from({ length: 7 }, (_, index) => ["env", String(index)]),
      ["other", "one"],
    ]);
    expect(sanitizeModelPresets(undefined)).toBeUndefined();
  });

  it("keeps at most one default preset per environment and drops it when the preset is removed", () => {
    const decoded = sanitizeModelPresets([
      { ...preset, id: "a", isDefault: true },
      { ...preset, id: "b", isDefault: true },
      { ...preset, id: "c", isDefault: false },
      { ...preset, id: "d", environmentId: EnvironmentId.make("other"), isDefault: true },
      { ...preset, id: "e", environmentId: EnvironmentId.make("other"), isDefault: true },
    ]);
    expect(decoded).toEqual([
      { ...preset, id: "a", isDefault: true },
      { ...preset, id: "b" },
      { ...preset, id: "c" },
      { ...preset, id: "d", environmentId: EnvironmentId.make("other"), isDefault: true },
      { ...preset, id: "e", environmentId: EnvironmentId.make("other") },
    ]);

    const afterReload = sanitizeModelPresets(JSON.parse(JSON.stringify(decoded)));
    expect(afterReload?.filter((entry) => entry.isDefault)).toEqual([
      { ...preset, id: "a", isDefault: true },
      { ...preset, id: "d", environmentId: EnvironmentId.make("other"), isDefault: true },
    ]);

    const afterRemovingDefault = sanitizeModelPresets(
      afterReload?.filter((entry) => entry.id !== "a"),
    );
    expect(
      afterRemovingDefault?.find(
        (entry) => entry.environmentId === preset.environmentId && entry.isDefault,
      ),
    ).toBeUndefined();
  });
});
