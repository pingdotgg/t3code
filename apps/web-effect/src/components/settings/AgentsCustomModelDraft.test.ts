import { describe, expect, it } from "@effect/vitest";
import { createModelCapabilities } from "@t3tools/shared/model";

import {
  addChoice,
  addDescriptor,
  applyPreset,
  copyDescriptorsFrom,
  definitionFromDraft,
  descriptorPresets,
  draftFromDefinition,
  updateChoice,
  validateDraft,
} from "./AgentsCustomModelDraft.ts";

describe("custom model draft", () => {
  it("round-trips a preset option with one default choice", () => {
    let draft = draftFromDefinition({ slug: "gpt-x", name: "gpt-x", capabilities: null });
    expect(draft.name).toBe("");
    const [reasoning] = descriptorPresets("codex");
    draft = addDescriptor(draft, reasoning ?? null);
    const option = draft.descriptors[0]!;
    draft = updateChoice(draft, option.key, option.choices[2]!.key, { isDefault: true });
    expect(draft.descriptors[0]!.choices.filter((choice) => choice.isDefault)).toHaveLength(1);
    const definition = definitionFromDraft({ ...draft, name: "  GPT X " });
    expect(definition.name).toBe("GPT X");
    expect(definition.capabilities?.optionDescriptors?.[0]).toMatchObject({
      id: "reasoningEffort",
      currentValue: "high",
    });
    expect(draftFromDefinition(definition).descriptors[0]!.choices.map((c) => c.isDefault)).toEqual(
      [false, false, true, false],
    );
  });

  it("mints fresh keys for every added part", () => {
    let draft = addDescriptor(
      draftFromDefinition({ slug: "m", name: "m", capabilities: null }),
      null,
    );
    draft = addChoice(addChoice(draft, draft.descriptors[0]!.key), draft.descriptors[0]!.key);
    const keys = [draft.descriptors[0]!.key, ...draft.descriptors[0]!.choices.map((c) => c.key)];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("reports apps/web's validation messages", () => {
    const empty = addDescriptor(
      draftFromDefinition({ slug: "m", name: "m", capabilities: null }),
      null,
    );
    expect(validateDraft(empty)).toBe("Option 1 needs an id.");
    const custom = applyPreset(empty, empty.descriptors[0]!.key, null);
    expect(custom.descriptors[0]!.id).toBe("");
  });

  it("copying from a Claude model drops its context window option", () => {
    const capabilities = createModelCapabilities({
      optionDescriptors: [
        {
          id: "contextWindow",
          label: "Context",
          type: "select",
          options: [{ id: "1m", label: "1M" }],
        },
        { id: "thinking", label: "Thinking", type: "boolean" },
      ],
    });
    const draft = copyDescriptorsFrom(
      draftFromDefinition({ slug: "c", name: "c", capabilities: null }),
      capabilities,
      "claudeAgent",
    );
    expect(draft.descriptors.map((descriptor) => descriptor.id)).toEqual(["thinking"]);
  });
});
