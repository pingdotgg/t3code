import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";

import {
  assistantCitationBaseHref,
  findAssistantCitationOccurrenceIndex,
  readStoredAssistantCitationComment,
  resolveAssistantCitationCommentDismissal,
  writeStoredAssistantCitationComment,
} from "./assistantCitationCommentDismissal";

describe("resolveAssistantCitationCommentDismissal", () => {
  it("commits typed text when the popover is dismissed by clicking away", () => {
    expect(
      resolveAssistantCitationCommentDismissal({
        reason: "outside-press",
        draft: "needs a retry",
        savedComment: undefined,
      }),
    ).toEqual({ kind: "commit", comment: "needs a retry" });
  });
});

describe("stored citation comment persistence", () => {
  const citation = {
    version: 1 as const,
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("message"),
    text: "retry loop",
    start: 0,
    end: 10,
    prefix: "",
    suffix: "",
  };

  it("reads and writes a specific duplicate citation occurrence without disturbing siblings", () => {
    const baseHref = assistantCitationBaseHref(citation);
    const first = serializeAssistantCitation(withAssistantCitationComment(citation, "first note"));
    const second = serializeAssistantCitation(citation);
    const prompt = `Before ${first} middle ${second} after`;
    const secondStart = `Before ${first} middle `.length;

    expect(findAssistantCitationOccurrenceIndex(prompt, secondStart, baseHref)).toBe(1);
    expect(readStoredAssistantCitationComment(prompt, baseHref, 0)).toBe("first note");
    expect(readStoredAssistantCitationComment(prompt, baseHref, 1)).toBe("");
    expect(readStoredAssistantCitationComment(prompt, baseHref, 2)).toBeNull();

    const updated = writeStoredAssistantCitationComment(prompt, baseHref, 1, "second note");
    expect(updated).toBe(
      `Before ${first} middle ${serializeAssistantCitation(withAssistantCitationComment(citation, "second note"))} after`,
    );
    expect(
      writeStoredAssistantCitationComment(
        prompt,
        baseHref,
        1,
        "x".repeat(ASSISTANT_CITATION_MAX_COMMENT_LENGTH + 1),
      ),
    ).toBeNull();
    expect(
      writeStoredAssistantCitationComment("no citations here", baseHref, 0, "note"),
    ).toBeNull();
  });
});
