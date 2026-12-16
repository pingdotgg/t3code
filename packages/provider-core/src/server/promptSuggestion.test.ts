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
  it("rejects a predicted launched-thread completion notice", () => {
    const turn = {
      message: {
        messageId: MessageId.make("message:parent"),
        text: "Launch a thread to fix the tests and tell me when it finishes.",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
      inlineContextLength: 0,
      appThread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("t"),
        },
      },
    } as const;
    assert.isNull(
      offerablePromptSuggestion(
        turn,
        "The thread you launched, [Example](t3-thread://v2/example/mcp:launch:abc), ended: completed. Read it with t3_thread_read threadId mcp:launch:abc.",
      ),
    );
    assert.equal(offerablePromptSuggestion(turn, "Merge its changes"), "Merge its changes");
  });
});
