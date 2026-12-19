import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import type { PromptStashEntry } from "../../promptStashStore";
import { stashEntrySnippet } from "./ComposerStashMenu";

const entry = (prompt: string) => ({
  id: "stash-1",
  createdAt: "2026-10-01T00:00:00.000Z",
  prompt,
  attachments: [],
  droppedImageNames: [],
});

const textOf = (value: PromptStashEntry) => stashEntrySnippet(value).text;

describe("stashEntrySnippet", () => {
  it("cuts a long prompt on a whole character with no space before the ellipsis", () => {
    expect(textOf(entry(`${"a".repeat(89)}😀 and more`))).toBe(`${"a".repeat(89)}…`);
    expect(textOf(entry(`${"a".repeat(88)}😀 and more`))).toBe(`${"a".repeat(88)}😀…`);
    expect(textOf(entry(`${"a".repeat(89)} word`))).toBe(`${"a".repeat(89)}…`);
  });

  it("does not cut a combining mark off its letter", () => {
    expect(textOf(entry(`${"a".repeat(89)}कि and more`))).toBe(`${"a".repeat(89)}…`);
    expect(textOf(entry(`${"a".repeat(89)}e\u0301 and more`))).toBe(`${"a".repeat(89)}…`);
  });

  it("shows context chips by their label", () => {
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("readme"),
      label: "README.md",
    });
    expect(textOf(entry(`Summarize ${file} please`))).toBe("Summarize README.md please");
  });

  it("counts unreadable and still-saving images in an image-only prompt", () => {
    expect(textOf({ ...entry(""), unreadableImageNames: ["shot.png"] })).toBe("(1 image)");
    expect(
      textOf({
        ...entry(""),
        droppedImageNames: ["big.png"],
        unreadableImageNames: ["shot.png"],
      }),
    ).toBe("(2 images)");
    expect(textOf({ ...entry(""), pendingImageCount: 1 })).toBe("(1 image)");
  });
});
