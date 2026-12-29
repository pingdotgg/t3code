import { assert, describe, it } from "@effect/vitest";
import { MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

import type { ProviderAdapterTurnInput, ProviderAdapterTurnMessage } from "./ProviderAdapter.ts";
import {
  canSuggestPrompt,
  offerablePromptSuggestion,
  promptSuggestionSource,
  repeatsAttachmentPrompt,
} from "./promptSuggestion.ts";

describe("canSuggestPrompt", () => {
  const rootThread = {
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread:root"),
    },
    delegatedFrom: undefined,
  } as unknown as ProviderAdapterTurnInput["appThread"];
  const delegatedThread = {
    lineage: {
      parentThreadId: ThreadId.make("thread:parent"),
      relationshipToParent: "subagent" as const,
      rootThreadId: ThreadId.make("thread:parent"),
    },
    delegatedFrom: undefined,
  } as unknown as ProviderAdapterTurnInput["appThread"];
  const continuationMessage: ProviderAdapterTurnMessage = {
    messageId: MessageId.make("message:cont"),
    text: "Continue where you left off.",
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
  };
  const humanPrompt: ProviderAdapterTurnMessage = {
    messageId: MessageId.make("message:human"),
    text: "Run the checks and tell me whether to commit.",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
  };

  const continuation = {
    appThread: rootThread,
    threadId: ThreadId.make("thread:root"),
    runId: RunId.make("run:cont"),
    restartContinuationOfRunId: RunId.make("run:interrupted"),
    message: continuationMessage,
  };
  const resumed = { ...continuation, promptSuggestionMessage: humanPrompt };

  it("keeps suggestion exclusions when recovering a human prompt", () => {
    assert.isFalse(canSuggestPrompt(continuation));
    assert.isTrue(canSuggestPrompt(resumed));
    assert.isFalse(canSuggestPrompt({ ...resumed, appThread: delegatedThread }));
    assert.isFalse(canSuggestPrompt({ ...resumed, resume: true }));
    for (const promptSuggestionMessage of [
      { ...humanPrompt, scheduledTaskId: ScheduledTaskId.make("sched:1") },
      { ...humanPrompt, text: "/compact" },
    ]) {
      assert.isFalse(canSuggestPrompt({ ...continuation, promptSuggestionMessage }));
    }
  });

  it("preserves slash commands until a later steer replaces the interrupted prompt", () => {
    const turn = {
      ...continuation,
      promptSuggestionMessage: { ...humanPrompt, text: "/compact focus on tests" },
    } as ProviderAdapterTurnInput;
    assert.equal(promptSuggestionSource(turn, undefined).message.text, "/compact focus on tests");

    const fromAgentSteer = promptSuggestionSource(turn, {
      messageId: MessageId.make("message:agent-steer"),
      text: "Automated check.",
      attachments: [],
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.isFalse(canSuggestPrompt(fromAgentSteer));

    const fromHumanSteer = promptSuggestionSource(turn, humanPrompt);
    assert.isTrue(canSuggestPrompt(fromHumanSteer));
    assert.equal(fromHumanSteer.message, humanPrompt);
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

  it("ignores the continuation prefix when checking for attachment echoes", () => {
    const turn = {
      appThread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("thread:root"),
        },
        delegatedFrom: undefined,
      } as unknown as ProviderAdapterTurnInput["appThread"],
      inlineContextLength: 20,
      message: {
        messageId: MessageId.make("message:cont"),
        text: "Context...\n\nContinue where you left off.",
        attachments: [],
        createdBy: "agent" as const,
        creationSource: "server" as const,
      },
      promptSuggestionMessage: {
        messageId: MessageId.make("message:orig"),
        text: "Inspect this screenshot",
        attachments: [
          {
            type: "image" as const,
            id: "att:1",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 128,
          },
        ],
        createdBy: "user" as const,
        creationSource: "web" as const,
      },
    };
    assert.isNull(offerablePromptSuggestion(turn, "Inspect this screenshot"));
    assert.equal(
      offerablePromptSuggestion(turn, "Check the mobile layout"),
      "Check the mobile layout",
    );
  });
});
