import { describe, expect, it } from "@effect/vitest";
import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts";

import {
  assistantCitationDraftWithinLimit,
  selectedCitationPassage,
  extractQuotablePassages,
} from "./assistantCitationHelpers.ts";

describe("AssistantCitationSheet helpers", () => {
  it("keeps the selected occurrence when dragging either handle", () => {
    const text = "one 🚀 one";
    for (const [start, end] of [
      [7, 10],
      [10, 7],
    ] as const) {
      expect(selectedCitationPassage(text, start, end)).toEqual({ text: "one", start: 7, end: 10 });
    }
  });

  it("clamps a long passage without splitting an emoji", () => {
    const markdown = `${"a".repeat(ASSISTANT_CITATION_MAX_TEXT_LENGTH - 1)}\u{1F680}${"b".repeat(100)}`;
    const [passage] = extractQuotablePassages(markdown);
    expect(passage?.text).toBe("a".repeat(ASSISTANT_CITATION_MAX_TEXT_LENGTH - 1));
    expect(markdown.slice(passage!.start, passage!.end)).toBe(passage!.text);
  });

  it("extracts trimmed non-empty passages with exact offsets", () => {
    const markdown =
      "First paragraph here.\n\nSecond paragraph\nwith a line break.\n\n   \n\nThird.";
    const passages = extractQuotablePassages(markdown);
    expect(passages).toHaveLength(3);
    expect(passages[0]?.text).toBe("First paragraph here.");
    expect(markdown.slice(passages[0]!.start, passages[0]!.end)).toBe(passages[0]!.text);
    expect(passages[1]?.text).toBe("Second paragraph\nwith a line break.");
    expect(markdown.slice(passages[1]!.start, passages[1]!.end)).toBe(passages[1]!.text);
    expect(passages[2]?.text).toBe("Third.");
  });

  it("offers the delimiters of a Codex question block only outside a reply", () => {
    const markdown = ":::question_for_user{recommend=1}\n\nHow often?\n\n:::";
    const passages = extractQuotablePassages(markdown, { questions: true });
    expect(passages.map((passage) => passage.text)).toEqual(["How often?"]);
    expect(extractQuotablePassages(markdown).map((passage) => passage.text)).toEqual(
      markdown.split("\n\n"),
    );
    expect(markdown.slice(passages[0]!.start, passages[0]!.end)).toBe("How often?");
  });

  it("checks draft length limit with citations", () => {
    expect(assistantCitationDraftWithinLimit("Short reply")).toBe(true);
    expect(assistantCitationDraftWithinLimit("a".repeat(200_000))).toBe(false);
  });
});
