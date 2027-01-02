import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { getProviderOptionCurrentValue, unpickedReportedOptionIds } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  getPromptControlledTraits,
  getTraitSelectChange,
  pickProviderOption,
} from "./modelTraits.ts";

// regression: #71137 the catalog holds whichever session on the provider reported last
describe("options another session on the provider last reported", () => {
  const instanceId = ProviderInstanceId.make("acp");
  const effort: ProviderOptionDescriptor = {
    id: "effort",
    label: "Effort",
    type: "select",
    options: ["low", "high"].map((id) => ({ id, label: id })),
    currentValue: "high",
  };
  const autonomy: ProviderOptionDescriptor = {
    id: "autonomy",
    label: "Autonomy",
    type: "select",
    options: ["low", "high"].map((id) => ({ id, label: id })),
    currentValue: "high",
  };
  const web: ProviderOptionDescriptor = {
    id: "web",
    label: "Web",
    type: "boolean",
    currentValue: true,
  };
  const descriptors = [effort, autonomy, web];

  it("leaves an option the session reports unsaved, and saves the rest as shown", () => {
    const selection = { instanceId, model: "m", options: [{ id: "effort", value: "high" }] };
    const reported = {
      instanceId,
      model: "m",
      options: [
        { id: "effort", value: "low" },
        { id: "autonomy", value: "low" },
      ],
    };
    const sessionOptionIds = unpickedReportedOptionIds(selection, reported);
    expect(sessionOptionIds).toEqual(["autonomy"]);
    expect(
      getTraitSelectChange(
        { ...getPromptControlledTraits(descriptors, ""), descriptors, sessionOptionIds },
        effort,
        "",
        "low",
      )?.modelOptions,
    ).toEqual([
      { id: "effort", value: "low" },
      { id: "web", value: true },
    ]);
    // A draft has no session: what it shows is what it saves.
    expect(pickProviderOption(descriptors, [], "web", false)).toEqual([
      { id: "effort", value: "high" },
      { id: "autonomy", value: "high" },
      { id: "web", value: false },
    ]);
  });

  it("saves a session-reported option the pick had to move", () => {
    const conflicting: ReadonlyArray<ProviderOptionDescriptor> = [
      {
        ...effort,
        currentValue: "low",
        options: [
          { id: "low", label: "low" },
          { id: "high", label: "high", conflictsWith: [{ id: "web", value: true }] },
        ],
      },
      web,
    ];
    expect(pickProviderOption(conflicting, ["web"], "effort", "high")).toEqual([
      { id: "effort", value: "high" },
      { id: "web", value: false },
    ]);
  });

  it("shows an unpicked switch at its own session's value", () => {
    const selection = { instanceId, model: "m" };
    const reported = { ...selection, options: [{ id: "web", value: false }] };
    expect(getProviderOptionCurrentValue(web, selection, reported)).toBe(false);
    expect(
      buildTraitsTriggerDisplay({
        descriptors: [web],
        primarySelectDescriptorId: null,
        ultrathinkPromptControlled: false,
        modelSelection: selection,
        reportedModelSelection: reported,
      }).label,
    ).toBe("Web Off");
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
