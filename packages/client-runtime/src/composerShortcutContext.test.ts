import { describe, expect, it } from "@effect/vitest";

import {
  composerRequiresModifier,
  composerShortcutEmpty,
  type ComposerShortcutState,
} from "./composerShortcutContext.ts";

const empty: ComposerShortcutState = {
  editingQueuedMessage: false,
  pendingQuestion: false,
  hasNonPromptContent: false,
  preparingImages: false,
  pendingDraftWork: false,
  dictating: false,
  prompt: "  \n",
};

describe("composerShortcutEmpty", () => {
  it("is empty only while nothing owns the composer and the draft holds nothing", () => {
    expect(composerShortcutEmpty(empty)).toBe(true);
    for (const owner of [
      "editingQueuedMessage",
      "pendingQuestion",
      "hasNonPromptContent",
      "preparingImages",
      "pendingDraftWork",
      "dictating",
    ] as const) {
      expect(composerShortcutEmpty({ ...empty, [owner]: true })).toBe(false);
    }
    expect(composerShortcutEmpty({ ...empty, prompt: "hi" })).toBe(false);
  });

  it("needs a modifier as the send shortcut setting says", () => {
    expect(composerRequiresModifier("enter", "a\nb")).toBe(false);
    expect(composerRequiresModifier("mod-enter", "a")).toBe(true);
    expect(composerRequiresModifier("mod-enter-multiline", "a")).toBe(false);
    expect(composerRequiresModifier("mod-enter-multiline", "a\nb")).toBe(true);
  });
});
