import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { findBaselineSourceOrdinal } from "./ProviderTurnStartService.ts";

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
