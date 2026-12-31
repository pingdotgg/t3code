import { assert, describe, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
  it("rejects a sentence that says there is no suggestion", () => {
    const turn = {
      message: {
        messageId: MessageId.make("message:subtract"),
        text: "Add a subtract function.",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
      inlineContextLength: 0,
      appThread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("thread:subtract"),
        },
      },
    } as const;
    for (const explanation of [
      "Next step isn't obvious, so no suggestion.",
      "<system-reminder> is not present; nothing to suggest.",
    ]) {
      assert.isNull(offerablePromptSuggestion(turn, explanation));
    }
    for (const prompt of [
      "Add a test for when autocomplete returns no suggestions.",
      "Use this exact label: No suggestions.",
      "No suggestions 应该翻译成中文",
    ]) {
      assert.equal(offerablePromptSuggestion(turn, prompt), prompt);
    }
  });
});
