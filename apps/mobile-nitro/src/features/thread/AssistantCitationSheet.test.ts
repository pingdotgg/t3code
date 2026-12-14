import { describe, expect, it } from "@effect/vitest";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import {
  createAssistantTextSelector,
  findAssistantCitationText,
  formatAssistantCitationHref,
  parseAssistantCitationHref,
} from "@t3tools/shared/assistantCitations";

import {
  assistantCitationDraftWithinLimit,
  extractQuotablePassages,
} from "./assistantCitationHelpers.ts";

describe("AssistantCitationSheet helpers", () => {
  it("clamps a long passage without splitting an emoji, so the quote still resolves", () => {
    const markdown = `${"a".repeat(ASSISTANT_CITATION_MAX_TEXT_LENGTH - 1)}\u{1F680}${"b".repeat(100)}`;
    const [passage] = extractQuotablePassages(markdown);
    expect(markdown.slice(passage!.start, passage!.end)).toBe(passage!.text);
    const selector = createAssistantTextSelector(markdown, passage!.start, passage!.end)!;
    const citation = parseAssistantCitationHref(
      formatAssistantCitationHref({
        version: 1,
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make("message"),
        ...selector,
      }),
    );
    expect(citation?.text).not.toContain("\uFFFD");
    expect(findAssistantCitationText(markdown, citation!)).toEqual({
      start: passage!.start,
      end: passage!.end,
    });
    expect(passage!.text).toBe("a".repeat(ASSISTANT_CITATION_MAX_TEXT_LENGTH - 1));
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

  it("checks draft length limit with citations", () => {
    expect(assistantCitationDraftWithinLimit("Short reply")).toBe(true);
    expect(assistantCitationDraftWithinLimit("a".repeat(200_000))).toBe(false);
  });
});
