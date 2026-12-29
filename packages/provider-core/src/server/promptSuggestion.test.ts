import { assert, describe, it } from "@effect/vitest";
import { MessageId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

import { canSuggestPrompt, repeatsAttachmentPrompt } from "./promptSuggestion.ts";

describe("canSuggestPrompt", () => {
  const rootThread = {
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("root"),
    },
  } as Parameters<typeof canSuggestPrompt>[0]["appThread"];
  const delegatedThread = {
    lineage: {
      parentThreadId: ThreadId.make("parent"),
      relationshipToParent: "subagent",
      rootThreadId: ThreadId.make("parent"),
    },
  } as Parameters<typeof canSuggestPrompt>[0]["appThread"];
  const completionMessage = {
    text: "Delegated task finished.",
    attachments: [],
    createdBy: "agent" as const,
    creationSource: "server" as const,
    delegatedCompletion: {
      parentRunId: RunId.make("run-parent"),
      generation: 1,
      taskIds: [NodeId.make("task-1")],
    },
  };

  it("allows delegated completion wakes on human-initiated parent threads only", () => {
    assert.isTrue(
      canSuggestPrompt({
        appThread: rootThread,
        message: completionMessage,
        delegatedCompletionFromUserTurn: true,
      }),
    );
    assert.isFalse(
      canSuggestPrompt({
        appThread: rootThread,
        message: completionMessage,
        delegatedCompletionFromUserTurn: false,
      }),
    );
    assert.isFalse(
      canSuggestPrompt({
        appThread: delegatedThread,
        message: completionMessage,
        delegatedCompletionFromUserTurn: true,
      }),
    );
  });
});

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
