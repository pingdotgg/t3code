import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { ModelOption } from "../../lib/modelOptions";
import {
  modelSupportsPresetRuntime,
  presetSelectionKey,
  presetStopForPosition,
  suggestedModelPresets,
} from "./model-preset-switcher";

function model(instance: string, slug: string): ModelOption {
  return {
    key: `${instance}:${slug}`,
    label: slug,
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
});
