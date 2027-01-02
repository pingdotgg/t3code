import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { describe, expect, it } from "vite-plus/test";

import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { buildProviderOptionSelectionsFromDescriptors } from "@t3tools/shared/model";

import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  replaceDescriptorCurrentValue,
  withoutReportedOptions,
  withReportedToggles,
} from "./modelTraits.ts";

// regression: #71137 changing one option also saved the catalog's value of every other option
describe("a pick in a thread whose session reports its own values", () => {
  const levels = ["low", "high"].map((id) => ({ id, label: id }));
  const descriptors: ReadonlyArray<ProviderOptionDescriptor> = [
    { id: "autonomy", label: "Autonomy", type: "select", options: levels, currentValue: "high" },
    { id: "effort", label: "Effort", type: "select", options: levels, currentValue: "low" },
    { id: "search", label: "Search", type: "boolean", currentValue: false },
    { id: "catalogOnly", label: "Other", type: "select", options: levels, currentValue: "low" },
  ];
  const instanceId = ProviderInstanceId.make("agent");
  const selection = { instanceId, model: "a", options: [] };
  const reportedSelection = {
    instanceId,
    model: "a",
    options: [
      { id: "autonomy", value: "low" },
      { id: "effort", value: "low" },
      { id: "search", value: true },
    ],
  };

  it("saves the pick and leaves the session's own values unset", () => {
    const shown = withReportedToggles(descriptors, selection, reportedSelection);
    expect(shown.find(({ id }) => id === "search")?.currentValue).toBe(true);
    expect(
      withoutReportedOptions(
        buildProviderOptionSelectionsFromDescriptors(
          replaceDescriptorCurrentValue(shown, "effort", "high"),
        ),
        { pickedId: "effort", descriptors: shown, selection, reportedSelection },
      ),
    ).toEqual([
      { id: "effort", value: "high" },
      { id: "catalogOnly", value: "low" },
    ]);
  });

  it("keeps what the thread already set, and every value when nothing is reported", () => {
    const explicit = { ...selection, options: [{ id: "autonomy", value: "high" }] };
    const saved = buildProviderOptionSelectionsFromDescriptors(
      replaceDescriptorCurrentValue(descriptors, "effort", "high"),
    );
    expect(
      withoutReportedOptions(saved, {
        pickedId: "effort",
        descriptors,
        selection: explicit,
        reportedSelection,
      })?.map(({ id }) => id),
    ).toEqual(["autonomy", "effort", "catalogOnly"]);
    expect(
      withoutReportedOptions(saved, {
        pickedId: "effort",
        descriptors,
        selection,
        reportedSelection: { ...reportedSelection, model: "b" },
      }),
    ).toEqual(saved);
  });
});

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

  it("keeps the Fast indicator when a custom preset's tier labels are translated", () => {
    const display = buildTraitsTriggerDisplay({
      descriptors: [
        {
          id: "serviceTier",
          label: "Velocidad",
          type: "select",
          options: [
            { id: "default", label: "Estándar", isDefault: true },
            { id: "fast", label: "Rápido" },
          ],
          currentValue: "fast",
        },
      ],
      primarySelectDescriptorId: null,
      ultrathinkPromptControlled: false,
    });

    expect(display).toMatchObject({ label: "Rápido", speedIcon: "fast" });
  });
});
