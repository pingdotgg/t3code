import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  definitionFromDraft,
  draftFromDefinition,
  settleCustomModel,
  type CustomModelDraft,
} from "./customModelEditor.ts";

const draft = (overrides: Partial<CustomModelDraft>): CustomModelDraft => ({
  slug: "my-model",
  name: "",
  descriptors: [],
  ...overrides,
});

describe("custom model editor", () => {
  it("round-trips a definition through the draft, marking the current value as default", () => {
    const definition = definitionFromDraft(
      draft({
        name: " My Model ",
        descriptors: [
          {
            key: "a",
            type: "select",
            id: "reasoningEffort",
            label: "Reasoning",
            choices: [
              { key: "a1", id: "low", label: "Low", isDefault: false },
              { key: "a2", id: "high", label: "", isDefault: true },
            ],
          },
          { key: "b", type: "boolean", id: "fastMode", label: "Fast Mode", choices: [] },
        ],
      }),
    );

    expect(definition).toEqual({
      slug: "my-model",
      name: "My Model",
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "high", isDefault: true },
            ],
            currentValue: "high",
          },
          { id: "fastMode", label: "Fast Mode", type: "boolean" },
        ],
      },
    });

    const reopened = draftFromDefinition(definition);
    expect(reopened.name).toBe("My Model");
    expect(reopened.descriptors.map((descriptor) => descriptor.id)).toEqual([
      "reasoningEffort",
      "fastMode",
    ]);
    expect(reopened.descriptors[0]!.choices.map((choice) => choice.isDefault)).toEqual([
      false,
      true,
    ]);
  });

  it("leaves saved options as they were when only the name changes", () => {
    const capabilities = {
      optionDescriptors: [
        {
          id: "level",
          label: "Level",
          type: "select" as const,
          role: "reasoning" as const,
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
            { id: "ultrathink", label: "Ultrathink" },
          ],
          currentValue: "low",
          promptInjectedValues: ["ultrathink"],
        },
      ],
    };
    const opened = draftFromDefinition({ slug: "my-model", name: "Old", capabilities });
    expect(definitionFromDraft({ ...opened, name: "New" }).capabilities).toEqual(capabilities);
  });

  it("keeps editing the model a lost reply had added", () => {
    const sent = definitionFromDraft(draft({}));
    const settle = (next: CustomModelDraft, stored = [sent]) =>
      settleCustomModel({ kind: "add" }, next, [], stored, sent, mSource);
    const option = { key: "a", type: "select", id: "", label: "", choices: [] } as const;

    expect(settle(draft({}))).toEqual({ kind: "saved" });
    expect(settle(draft({ descriptors: [option] }))).toMatchObject({ field: "options" });
    expect(settle(draft({ name: "Renamed" }))).toMatchObject({
      kind: "write",
      customModels: [{ slug: "my-model", name: "Renamed" }],
    });
    // Someone else's model of that name is still a duplicate.
    expect(settle(draft({}), [{ ...sent, name: "Theirs" }])).toMatchObject({ field: "slug" });
  });
});
