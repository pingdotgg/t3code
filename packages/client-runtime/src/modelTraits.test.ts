import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  getPersistentMode,
  parsePersistentCommand,
  pickPersistentMode,
  type PreviousEffort,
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
});

it("only toggles Persistent for a supporting Codex model and preserves the other options", () => {
  const selection = {
    instanceId: ProviderInstanceId.make("remote-codex"),
    model: "test-model",
    options: [
      { id: "serviceTier", value: "priority" },
      { id: "reasoningEffort", value: "high" },
    ],
  };
  const descriptor = {
    id: "reasoningEffort",
    label: "Reasoning",
    type: "select" as const,
    options: ["medium", "high", "persistent"].map((id) => ({
      id,
      label: id,
      isDefault: id === "medium",
    })),
  };
  const provider = {
    driver: ProviderDriverKind.make("codex"),
    models: [
      {
        slug: selection.model,
        name: "Test",
        isCustom: false,
        capabilities: { optionDescriptors: [descriptor] },
      },
    ],
  };
  expect(getPersistentMode({ ...provider, models: [] }, selection)).toBeNull();
  expect(
    getPersistentMode({ ...provider, driver: ProviderDriverKind.make("other") }, selection),
  ).toBeNull();
  const previous: { current: PreviousEffort } = { current: null };
  const mode = getPersistentMode(provider, selection)!;
  const enabled = pickPersistentMode(mode, "thread-a", previous, false);
  expect(enabled.options).toEqual([
    { id: "serviceTier", value: "priority" },
    { id: "reasoningEffort", value: "persistent" },
  ]);
  const active = getPersistentMode(provider, enabled)!;
  expect(pickPersistentMode(active, "thread-a", previous, true)).toEqual(enabled);
  expect(pickPersistentMode(active, "thread-b", previous, false).options?.at(-1)?.value).toBe(
    "medium",
  );
  expect(pickPersistentMode(active, "thread-a", previous, false)).toEqual(selection);
});

it("consumes only a leading /persistent command and preserves the task", () => {
  expect(parsePersistentCommand("/persistent  ")).toEqual({ prompt: "" });
  expect(parsePersistentCommand("/persistent fix it\nthen test")).toEqual({
    prompt: "fix it\nthen test",
  });
  expect(parsePersistentCommand("/goal use /persistent")).toBeNull();
  expect(parsePersistentCommand("/persistent-file")).toBeNull();
});
