import { assert, describe, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

import { offerablePromptSuggestion, repeatsAttachmentPrompt } from "./promptSuggestion.ts";

describe("repeatsAttachmentPrompt", () => {
  it("rejects the attachment-only placeholder after a text-only turn", () => {
    const turn = {
      message: {
        messageId: MessageId.make("message:follow-up"),
        text: "Thanks, now fix the bug.",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
    } as const;
    assert.isTrue(repeatsAttachmentPrompt(turn, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT));
    assert.isTrue(
      repeatsAttachmentPrompt(turn, `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`),
    );
    assert.isTrue(
      repeatsAttachmentPrompt(turn, "[User attached one or more files without additional text.]"),
    );
    assert.isFalse(repeatsAttachmentPrompt(turn, "Run the tests."));
  });
});

describe("offerablePromptSuggestion", () => {
  // A model told "If there's no clear follow-up, reply with nothing" can answer with a placeholder.
  it("offers nothing when the model writes a placeholder instead of an empty reply", () => {
    const turn = {
      message: {
        messageId: MessageId.make("message:human"),
        text: "Fix the failing test.",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
      inlineContextLength: 0,
      appThread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("thread:human"),
        },
      },
    } as const;
    assert.isNull(offerablePromptSuggestion(turn, "(Empty)"));
    assert.isNull(offerablePromptSuggestion(turn, "Next step isn't obvious, so no suggestion."));
    assert.equal(offerablePromptSuggestion(turn, "Run the tests."), "Run the tests.");
    for (const request of [
      "Add a test for when autocomplete returns no suggestions.",
      "Change the empty state text to: No suggestions.",
    ]) {
      assert.equal(offerablePromptSuggestion(turn, request), request);
    }
  });
});
