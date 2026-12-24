import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EnvironmentId,
  GuestMessageId,
  MessageId,
  NodeId,
  NOT_TYPED_MESSAGE_ID_PREFIX,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { findBaselineSourceOrdinal } from "./ProviderTurnStartService.ts";
import { isTypedByUser } from "./typedByUser.ts";

const now = DateTime.makeUnsafe(0);
const threadId = ThreadId.make("baseline");
const instanceId = ProviderInstanceId.make("codex");

function run(
  ordinal: number,
  status: OrchestrationV2Run["status"],
  checkpointId: CheckpointId | null = null,
): OrchestrationV2Run {
  return {
    id: RunId.make(`run-${ordinal}`),
    threadId,
    ordinal,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "test-model" },
    providerThreadId: null,
    userMessageId: MessageId.make(`message-${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId,
    contextHandoffId: null,
  };
}

const checkpointId = CheckpointId.make("checkpoint-1");
const completed = run(1, "completed", checkpointId);
const cancelled = run(2, "cancelled");
const checkpoint: OrchestrationV2Checkpoint = {
  id: checkpointId,
  threadId,
  scopeId: CheckpointScopeId.make("scope"),
  runId: completed.id,
  nodeId: NodeId.make("node-1"),
  parentCheckpointId: null,
  ordinalWithinScope: 1,
  appRunOrdinal: 1,
  ref: CheckpointRef.make("refs/test/baseline"),
  status: "ready",
  files: [],
  capturedAt: now,
};

function promoted(owner: number, messageOrdinal = 2): OrchestrationV2TurnItem {
  return {
    type: "user_message",
    id: TurnItemId.make(`promoted-${messageOrdinal}`),
    threadId,
    runId: RunId.make(`run-${owner}`),
    messageId: MessageId.make(`message-${messageOrdinal}`),
    createdBy: "user",
    creationSource: "web",
    inputIntent: "promoted_queued_to_steer",
    text: "Queued follow-up",
    attachments: [],
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: messageOrdinal,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: now,
    updatedAt: now,
  };
}

it.effect.each([
  { label: "a queued message steered into the previous run", prompt: promoted(1), expected: 1 },
  { label: "a removed queued message" },
  { label: "a queued message that ran", second: run(2, "completed"), prompt: promoted(1) },
  { label: "a message steered into the starting run", prompt: promoted(3) },
  { label: "a checkpoint capture error", prompt: promoted(1), checkpointStatus: "error" },
  { label: "a failed source run", first: run(1, "failed", checkpointId), prompt: promoted(1) },
])("selects the baseline after $label", ({ first, second, prompt, checkpointStatus, expected }) =>
  Effect.gen(function* () {
    const source = yield* findBaselineSourceOrdinal(
      [first ?? completed, second ?? cancelled],
      { ordinal: 3 },
      (id) =>
        Effect.succeed(prompt?.type === "user_message" && prompt.messageId === id ? prompt : null),
      (id) =>
        Effect.succeed({
          checkpoints:
            id === checkpoint.id
              ? [{ ...checkpoint, status: checkpointStatus === "error" ? "error" : "ready" }]
              : [],
        }),
    );
    assert.equal(source, expected);
  }),
);

type Message = Parameters<typeof isTypedByUser>[0];

const typed: Message = {
  id: MessageId.make("message:typed"),
  text: "Fix the login page",
  attachments: [],
  createdBy: "user",
  creationSource: "web",
};
const record = { version: 1 as const, contextId: ComposerContextId.make("chip"), label: "chip" };
const withRecord = (chip: ComposerContextRecord): Message => ({
  ...typed,
  context: { version: 1, records: [chip] },
});
const typedWithMention: Message = {
  ...withRecord({ ...record, kind: "mention", path: "src/login.ts" }),
  creationSource: "mobile",
};

// regression: #24131 each of these reached Claude Code as if the user had typed all of it
it.each<[string, Message]>([
  ["an agent's message", { ...typed, createdBy: "agent" }],
  ["a queued message an agent edited", { ...typed, creationSource: "mcp" }],
  ["a message T3 sent", { ...typed, creationSource: "server" }],
  ["a scheduled message", { ...typed, scheduledTaskId: ScheduledTaskId.make("task:daily") }],
  [
    "a guest's message the owner sent",
    {
      ...typed,
      context: {
        version: 1,
        records: [],
        guest: { guestMessageId: GuestMessageId.make("guest:1"), name: "Sam", text: typed.text },
      },
    },
  ],
  [
    "a message an MCP app wrote",
    { ...typed, id: MessageId.make(`${NOT_TYPED_MESSAGE_ID_PREFIX}1`) },
  ],
  [
    "a message with terminal output",
    withRecord({
      ...record,
      kind: "terminal",
      terminalId: "terminal:1",
      terminalLabel: "zsh",
      lineStart: 1,
      lineEnd: 1,
      text: "build failed",
    }),
  ],
  [
    "a message that quotes a reply",
    {
      ...typed,
      text: `Explain ${serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment:local"),
        threadId: ThreadId.make("thread:quoted"),
        messageId: MessageId.make("message:reply"),
        text: "the cache",
        start: 0,
        end: 9,
        prefix: "",
        suffix: "",
      })}`,
    },
  ],
  [
    "a captured window, whose text goes into the prompt",
    {
      ...typed,
      attachments: [
        {
          type: "image",
          id: ChatAttachmentId.make("capture"),
          name: "window.png",
          mimeType: "image/png",
          sizeBytes: 1,
          source: {
            kind: "snap-shot",
            capturedAt: "2026-12-24T00:00:00.000Z",
            appName: "Browser",
            windowTitle: "Inbox",
          },
        },
      ],
    },
  ],
])("does not count %s as typed by the user", (_name, message) => {
  assert.isTrue(isTypedByUser(typedWithMention));
  assert.isFalse(isTypedByUser(message));
});
