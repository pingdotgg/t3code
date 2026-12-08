import { createModelCapabilities } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import {
  definitionFromDraft,
  descriptorsFromCapabilities,
  draftFromDefinition,
  type CustomModelDraft,
} from "./customModelEditor.logic";

const draft = (overrides: Partial<CustomModelDraft>): CustomModelDraft => ({
  slug: "my-model",
  name: "",
  descriptors: [],
  ...overrides,
});

describe("customModelEditor.logic", () => {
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

  it("keeps option roles through copy and edit, dropping reasoning when a select becomes a toggle", () => {
    const capabilities = createModelCapabilities({
      optionDescriptors: [
        {
          id: "thinking_budget",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          options: [{ id: "low", label: "Low", isDefault: true }],
        },
        {
          id: "session_mode",
          label: "Mode",
          type: "select",
          role: "mode",
          options: [{ id: "ask", label: "Ask", isDefault: true }],
        },
        { id: "yolo", label: "Yolo", type: "boolean", role: "mode" },
      ],
    });
    const roles = (next: CustomModelDraft) =>
      definitionFromDraft(next).capabilities?.optionDescriptors?.map(
        (descriptor) => descriptor.role,
      );
    const edited = draftFromDefinition({ slug: "my-model", name: "my-model", capabilities });

    expect(roles(draft({ descriptors: descriptorsFromCapabilities(capabilities, null) }))).toEqual([
      "reasoning",
      "mode",
      "mode",
    ]);
    expect(roles(edited)).toEqual(["reasoning", "mode", "mode"]);
    expect(
      roles({
        ...edited,
        descriptors: edited.descriptors.map((descriptor) => ({ ...descriptor, type: "boolean" })),
      }),
    ).toEqual([undefined, "mode", "mode"]);
  });
});
