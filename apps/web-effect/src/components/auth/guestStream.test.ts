import {
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type GuestStreamEvent } from "@t3tools/contracts/guestStream";
import { type OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  applyGuestStreamEvent,
  initialGuestStreamState,
  type GuestStreamState,
} from "./guestStream.ts";

const now = DateTime.makeUnsafe("2026-10-23T10:00:00.000Z");
const threadId = ThreadId.make("thread-test");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const guestMessageId = GuestMessageId.make("approved");
const runId = RunId.make("run-queued");

const projection: OrchestrationV2ThreadProjection = {
  thread: {
    id: threadId,
    projectId: ProjectId.make("project-test"),
    title: "Thread",
    providerInstanceId: instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
  runs: [
    {
      id: runId,
      threadId,
      ordinal: 2,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("m-approved"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "queued",
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  ],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [
    {
      id: MessageId.make("m-approved"),
      threadId,
      runId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Why?",
      context: { version: 1, records: [], guest: { guestMessageId, name: "Sam", text: "Why?" } },
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
  ],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: now,
};

const apply = (events: ReadonlyArray<GuestStreamEvent>, state = initialGuestStreamState) =>
  events.reduce<GuestStreamState>(applyGuestStreamEvent, state);

it("an approved message from a queued run stays visible when the share opens after approval", () => {
  const opened = apply([
    {
      type: "view",
      view: {
        shareId: GuestShareId.make("share-1"),
        title: "Fix login",
        guestName: "Sam",
        expiresAt: "2026-10-24T00:00:00.000Z",
        messages: [
          { id: guestMessageId, text: "Why?", status: "sent", submittedAt: "2026-10-23T10:00:00Z" },
        ],
        model: { driver: null, name: "gpt-5.4" },
      },
    },
    { type: "thread", item: { kind: "snapshot", snapshotSequence: 1, projection } },
  ]);
  assert.deepStrictEqual([...opened.awaitingRowIds], [guestMessageId]);

  const placed = apply(
    [
      {
        type: "thread",
        item: {
          kind: "event",
          sequence: 2,
          event: {
            id: EventId.make("event-2"),
            type: "turn-item.updated",
            threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("u1"),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "user_message",
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("u1"),
              inputIntent: "turn_start",
              text: "Why?",
              context: {
                version: 1,
                records: [],
                guest: { guestMessageId, name: "Sam", text: "Why?" },
              },
              attachments: [],
            },
          },
        },
      },
    ],
    opened,
  );
  assert.strictEqual(placed.awaitingRowIds.size, 0);
});
