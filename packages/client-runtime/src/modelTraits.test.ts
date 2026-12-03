import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildTraitsTriggerDisplay, getDescriptorStringValue } from "./modelTraits.ts";

describe("buildTraitsTriggerDisplay", () => {
  it.each([
    { currentValue: undefined, defaultValue: undefined, value: null, label: "Thinking" },
    { currentValue: undefined, defaultValue: "high", value: "high", label: "High" },
    { currentValue: "low", defaultValue: undefined, value: "low", label: "Low" },
    { currentValue: "max", defaultValue: "high", value: "max", label: "Max" },
    { id: "effort", currentValue: undefined, defaultValue: undefined, value: null, label: "" },
  ])("labels Pi thinking without inventing a selection: $label ($value)", (input) => {
    const descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = {
      id: input.id ?? "thinking",
      label: "Thinking",
      type: "select",
      options: ["low", "high", "max"].map((id) => ({
        id,
        label: id[0]!.toUpperCase() + id.slice(1),
        ...(id === input.defaultValue ? { isDefault: true } : {}),
      })),
      ...(input.currentValue ? { currentValue: input.currentValue } : {}),
    };

    expect(
      buildTraitsTriggerDisplay({
        descriptors: [descriptor],
        primarySelectDescriptorId: descriptor.id,
        ultrathinkPromptControlled: false,
      }).label,
    ).toBe(input.label);
    expect(getDescriptorStringValue(descriptor)).toBe(input.value);
  });

  it("falls back to Ultracode Off only when no other trait label is present", () => {
    const ultracodeOff: ProviderOptionDescriptor = {
      id: "ultracode",
      label: "Ultracode",
      type: "boolean",
      currentValue: false,
    };

    expect(
      buildTraitsTriggerDisplay({
        descriptors: [ultracodeOff],
        primarySelectDescriptorId: null,
        ultrathinkPromptControlled: false,
      }),
    ).toEqual({ label: "Ultracode Off", speedLabel: null, ultracode: false });

    expect(
      buildTraitsTriggerDisplay({
        descriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: [{ id: "high", label: "High", isDefault: true }],
            currentValue: "high",
          },
          ultracodeOff,
        ],
        primarySelectDescriptorId: "effort",
        ultrathinkPromptControlled: false,
      }),
    ).toEqual({ label: "High", speedLabel: null, ultracode: false });

    expect(
      buildTraitsTriggerDisplay({
        descriptors: [
          { id: "fastMode", label: "Fast Mode", type: "boolean", currentValue: false },
          ultracodeOff,
        ],
        primarySelectDescriptorId: null,
        ultrathinkPromptControlled: false,
      }),
    ).toEqual({ label: "Normal", speedLabel: null, ultracode: false });
  });
});
