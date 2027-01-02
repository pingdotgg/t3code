import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  getTraitSelectChange,
  withoutReportedOptions,
} from "./modelTraits.ts";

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

  it("shows the speed tier the session reports", () => {
    const thread = { instanceId: ProviderInstanceId.make("acp"), model: "m", options: [] };
    expect(
      buildTraitsTriggerDisplay({
        descriptors: [
          {
            id: "serviceTier",
            label: "Speed",
            type: "select",
            options: [
              { id: "default", label: "Standard" },
              { id: "fast", label: "Fast" },
            ],
            currentValue: "default",
          },
        ],
        primarySelectDescriptorId: null,
        ultrathinkPromptControlled: false,
        modelSelection: thread,
        reportedModelSelection: { ...thread, options: [{ id: "serviceTier", value: "fast" }] },
      }),
    ).toMatchObject({ label: "Fast", speedIcon: "fast" });
  });

  it("shows an on/off option the session reports, unless the user set it", () => {
    const thread = { instanceId: ProviderInstanceId.make("acp"), model: "m" };
    const label = (picked?: boolean) =>
      buildTraitsTriggerDisplay({
        descriptors: [{ id: "web", label: "Web", type: "boolean", currentValue: picked ?? false }],
        primarySelectDescriptorId: null,
        ultrathinkPromptControlled: false,
        modelSelection: {
          ...thread,
          options: picked === undefined ? [] : [{ id: "web", value: picked }],
        },
        reportedModelSelection: { ...thread, options: [{ id: "web", value: true }] },
      }).label;
    expect([label(), label(false)]).toEqual(["Web On", "Web Off"]);
  });
});

describe("withoutReportedOptions", () => {
  // regression: #71137 picking an effort also saved the catalog's autonomy over the session's own
  it("saves a pick without the options the session reports and the user never set", () => {
    const select = (id: string, currentValue: string) => ({
      id,
      label: id,
      type: "select" as const,
      options: ["low", "medium", "high"].map((level) => ({ id: level, label: level })),
      currentValue,
    });
    const effort = select("effort", "medium");
    const descriptors = [effort, select("autonomy", "low"), select("speed", "medium")];
    const thread = { instanceId: ProviderInstanceId.make("acp"), model: "m" };
    const change = getTraitSelectChange(
      {
        descriptors,
        primarySelectDescriptor: effort,
        ultrathinkPromptControlled: false,
        ultrathinkInBodyText: false,
      },
      effort,
      "",
      "high",
    );
    expect(
      withoutReportedOptions(
        change!.modelOptions!,
        "effort",
        { ...thread, options: [{ id: "speed", value: "medium" }] },
        {
          ...thread,
          options: [
            { id: "effort", value: "medium" },
            { id: "autonomy", value: "high" },
            { id: "speed", value: "medium" },
          ],
        },
      ),
    ).toEqual([
      { id: "effort", value: "high" },
      { id: "speed", value: "medium" },
    ]);
  });
});
