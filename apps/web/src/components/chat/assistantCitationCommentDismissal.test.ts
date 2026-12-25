import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";

import {
  findAssistantCitationOccurrence,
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
    const first = serializeAssistantCitation(withAssistantCitationComment(citation, "first note"));
    const second = serializeAssistantCitation(citation);
    const prompt = `Before ${first} middle ${second} after`;
    const occurrence = findAssistantCitationOccurrence(
      prompt,
      `Before ${first} middle `.length,
      citation,
    );

    expect(occurrence).toMatchObject({ index: 1, count: 2 });
    expect(readStoredAssistantCitationComment(prompt, occurrence!)).toBe("");
    expect(writeStoredAssistantCitationComment(prompt, occurrence!, "second note")).toBe(
      `Before ${first} middle ${serializeAssistantCitation(withAssistantCitationComment(citation, "second note"))} after`,
    );
    expect(
      writeStoredAssistantCitationComment(
        prompt,
        occurrence!,
        "x".repeat(ASSISTANT_CITATION_MAX_COMMENT_LENGTH + 1),
      ),
    ).toBeNull();
  });

  it("does not retarget a surviving sibling after the dictated occurrence is removed", () => {
    const first = serializeAssistantCitation(citation);
    const second = serializeAssistantCitation(withAssistantCitationComment(citation, "keep"));
    const occurrence = findAssistantCitationOccurrence(`${first} ${second}`, 0, citation)!;
    expect(readStoredAssistantCitationComment(second, occurrence)).toBeNull();
    expect(writeStoredAssistantCitationComment(second, occurrence, "dictated")).toBeNull();
  });
});
