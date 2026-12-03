import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  makeSubagentConversationArtifacts,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";

const threadId = ThreadId.make("thread:chat-subagent-projection");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;

function makeRun(overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run {
  const startedAt = DateTime.makeUnsafe("2026-07-24T10:00:00.000Z");
  const completedAt = DateTime.makeUnsafe("2026-07-24T10:05:00.000Z");
  return {
    id: RunId.make("run:chat-subagent-1"),
    threadId,
    ordinal: 1,
    providerInstanceId: instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("user:1"),
    rootNodeId: NodeId.make("root"),
    activeAttemptId: RunAttemptId.make("attempt:1"),
    status: "completed",
    requestedAt: startedAt,
    startedAt,
    completedAt,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

function makeAssistantArtifacts(
  runId: RunId,
  id: string,
  turnItemId: string,
  text: string,
  ordinal: number,
) {
  const at = DateTime.makeUnsafe("2026-07-24T10:05:00.000Z");
  const artifacts = makeSubagentConversationArtifacts({
    messageId: MessageId.make(id),
    turnItemId: TurnItemId.make(turnItemId),
    threadId,
    rootNodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    role: "assistant",
    text,
    ordinal,
    now: at,
  });
  return {
    message: { ...artifacts.message, runId },
    turnItem: { ...artifacts.turnItem, runId },
  };
}

it("prefers the latest non-empty chat-reply:* message over trailing raw private text", () => {
  const run = makeRun();
  const rawBefore = makeAssistantArtifacts(
    run.id,
    "raw-1",
    "turn-item:raw-1",
    "Internal scratchpad.",
    1,
  );
  const publishedFirst = makeAssistantArtifacts(
    run.id,
    "chat-reply:1",
    "turn-item:chat-reply:1",
    "First user reply.",
    2,
  );
  const publishedSecond = makeAssistantArtifacts(
    run.id,
    "chat-reply:2",
    "turn-item:chat-reply:2",
    "Final user reply.",
    3,
  );
  const attachmentOnly = makeAssistantArtifacts(
    run.id,
    "chat-reply:3",
    "turn-item:chat-reply:3",
    "   ",
    4,
  );
  const rawAfter = makeAssistantArtifacts(
    run.id,
    "raw-2",
    "turn-item:raw-2",
    "Private trailing note.",
    5,
  );

  const selected = subagentResultForRun(
    {
      runs: [run],
      providerTurns: [],
      messages: [
        rawBefore.message,
        publishedFirst.message,
        publishedSecond.message,
        attachmentOnly.message,
        rawAfter.message,
      ],
      turnItems: [
        rawBefore.turnItem,
        publishedFirst.turnItem,
        publishedSecond.turnItem,
        attachmentOnly.turnItem,
        rawAfter.turnItem,
      ],
    },
    run,
  );
  assert.equal(selected.text, "Final user reply.");
  assert.equal(selected.messageId, publishedSecond.message.id);
  assert.equal(selected.turnItemId, publishedSecond.turnItem.id);

  const messagesOnlySelected = subagentResultForRun(
    {
      runs: [run],
      providerTurns: [],
      messages: [publishedSecond.message, rawAfter.message],
      turnItems: [rawAfter.turnItem],
    },
    run,
  );
  assert.equal(messagesOnlySelected.text, "Final user reply.");
  assert.equal(messagesOnlySelected.messageId, publishedSecond.message.id);
  assert.equal(messagesOnlySelected.turnItemId, null);
});

it("never falls back to trailing private text when a run published only an attachment-only chat_reply", () => {
  const run = makeRun();
  const rawBefore = makeAssistantArtifacts(
    run.id,
    "raw-1",
    "turn-item:raw-1",
    "Private thought.",
    1,
  );
  const attachmentOnly = makeAssistantArtifacts(
    run.id,
    "chat-reply:att-only",
    "turn-item:chat-reply:att-only",
    "",
    2,
  );
  const whitespaceOnly = makeAssistantArtifacts(
    run.id,
    "chat-reply:ws-only",
    "turn-item:chat-reply:ws-only",
    "   \n\t ",
    3,
  );
  const rawAfter = makeAssistantArtifacts(
    run.id,
    "raw-2",
    "turn-item:raw-2",
    "Sensitive trailing internal reasoning.",
    4,
  );

  const selected = subagentResultForRun(
    {
      runs: [run],
      providerTurns: [],
      messages: [
        rawBefore.message,
        attachmentOnly.message,
        whitespaceOnly.message,
        rawAfter.message,
      ],
      turnItems: [
        rawBefore.turnItem,
        attachmentOnly.turnItem,
        whitespaceOnly.turnItem,
        rawAfter.turnItem,
      ],
    },
    run,
  );
  assert.equal(selected.text, "");
  assert.equal(selected.messageId, whitespaceOnly.message.id);
  assert.equal(selected.turnItemId, whitespaceOnly.turnItem.id);

  // Messages-only projection (when turnItems only hold the private raw message) still must not leak private text.
  const messagesOnlySelected = subagentResultForRun(
    {
      runs: [run],
      providerTurns: [],
      messages: [attachmentOnly.message, rawAfter.message],
      turnItems: [rawAfter.turnItem],
    },
    run,
  );
  assert.equal(messagesOnlySelected.text, "");
  assert.equal(messagesOnlySelected.messageId, attachmentOnly.message.id);
  assert.equal(messagesOnlySelected.turnItemId, null);
});

it("keeps failure error reporting without leaking private text on failed Chat runs", () => {
  const run = makeRun({ status: "failed" });
  const at = DateTime.makeUnsafe("2026-07-24T10:05:00.000Z");
  const attachmentOnly = makeAssistantArtifacts(
    run.id,
    "chat-reply:att-only",
    "turn-item:chat-reply:att-only",
    "",
    1,
  );
  const rawPrivate = makeAssistantArtifacts(
    run.id,
    "raw-private",
    "turn-item:raw-private",
    "Private note",
    2,
  );
  const errorItem: OrchestrationV2TurnItem = {
    id: TurnItemId.make("turn-item:err-1"),
    threadId,
    runId: run.id,
    nodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 3,
    status: "failed",
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    type: "error",
    failure: {
      class: "provider_error",
      code: "provider_error",
      message: "Provider disconnected.",
      retryable: false,
    },
  };

  const selected = subagentResultForRun(
    {
      runs: [run],
      providerTurns: [],
      messages: [attachmentOnly.message, rawPrivate.message],
      turnItems: [attachmentOnly.turnItem, rawPrivate.turnItem, errorItem],
    },
    run,
  );
  assert.equal(selected.text, "Provider disconnected.");
  assert.equal(selected.messageId, null);
  assert.equal(selected.turnItemId, errorItem.id);
});
