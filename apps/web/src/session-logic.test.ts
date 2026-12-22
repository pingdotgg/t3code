import {
  MessageId,
  RuntimeRequestId,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  PlanId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type { ThreadRuntimeSummary } from "@t3tools/client-runtime/state/shell";
import { deriveMessagesTimelineRows } from "./components/chat/MessagesTimeline.logic";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveCanInterruptRunningThread,
  deriveTimelineEntriesFromVisibleTurnItems,
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
  deriveRevertTurnCountByUserMessageId,
  derivePhase,
  findLatestTaskList,
  isLatestRunSettled,
  selectMessageImageResources,
  type TimelineEntry,
  workEntryDisplayIndicatesToolFailure,
  workEntryIndicatesToolSuccess,
} from "./session-logic";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import {
  makeStreamingTimelineFixture,
  makeStreamingWorkTimelineFixture,
  makeThreadProjectionFixture,
  withStreamedText,
} from "./test-fixtures";
import type { ChatMessage } from "./types";

function streamingPlanArtifact(
  fixture: ReturnType<typeof makeStreamingWorkTimelineFixture>,
  markdown: string,
  status: "active" | "superseded",
): OrchestrationV2PlanArtifact {
  return {
    id: PlanId.make("live-plan"),
    threadId: fixture.threadId,
    runId: fixture.runId,
    nodeId: NodeId.make("live-node"),
    kind: "proposed_plan",
    markdown,
    status,
  };
}

describe("V2 session presentation", () => {
  it("shows a provider failure once when its duplicate assistant message arrived first", () => {
    const fixture = makeStreamingTimelineFixture();
    const text = "API Error: Connection refused (ECONNREFUSED)";
    const providerTurnId = ProviderTurnId.make("failed-turn");
    const assistant: OrchestrationV2TurnItem = {
      ...fixture.base("duplicate-error-message", fixture.runId, 8),
      providerTurnId,
      type: "assistant_message",
      messageId: MessageId.make("duplicate-error-message"),
      text,
      streaming: false,
    };
    const failure: OrchestrationV2TurnItem = {
      ...fixture.base("provider-failure", fixture.runId, 9),
      providerTurnId,
      type: "error",
      status: "failed",
      failure: { class: "transport_error", message: text, code: null, retryable: true },
    };
    const row = (item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem => ({
      item,
      position: item.ordinal,
      visibility: "local",
      sourceThreadId: fixture.threadId,
      sourceItemId: item.id,
    });
    const input = { visibleTurnItems: [row(assistant)], optimisticMessages: [] };
    const previous = deriveTimelineEntriesFromVisibleTurnItemsWithState(input);
    expect(previous.entries).toHaveLength(1);
    const nextInput = { ...input, visibleTurnItems: [...input.visibleTurnItems, row(failure)] };
    const next = deriveTimelineEntriesFromVisibleTurnItemsWithState(nextInput, previous);
    expect(next.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(nextInput));
    expect(next.entries.map((entry) => entry.kind)).toEqual(["work"]);
    expect(next.entries[0]?.id).toBe(failure.id);
  });

  it("uses run status as the settlement boundary", () => {
    const runId = RunId.make("run-1");
    expect(
      isLatestRunSettled(
        {
          runId,
          status: "completed",
          startedAt: "2026-06-20T00:00:00.000Z",
          completedAt: "2026-06-20T00:01:00.000Z",
        },
        null,
      ),
    ).toBe(true);
    expect(
      isLatestRunSettled(
        { runId, status: "running", startedAt: null, completedAt: null },
        { status: "running", activeRunId: runId },
      ),
    ).toBe(false);
    expect(
      isLatestRunSettled(
        { runId, status: "queued", startedAt: null, completedAt: null },
        { status: "running", activeRunId: RunId.make("run-active") },
      ),
    ).toBe(false);
  });

  it("offers Stop while a run is preparing/starting, not just once it's running (#13392)", () => {
    const runtimeWithStatus = (
      status: ThreadRuntimeSummary["status"],
      activeRunId: RunId | null = null,
    ): ThreadRuntimeSummary => ({
      status,
      activeRunId,
      providerInstanceId: ProviderInstanceId.make("claude-default"),
      providerName: null,
      lastError: null,
      updatedAt: "2026-09-29T00:00:00.000Z",
    });
    const runId = RunId.make("run-stop-while-starting");

    for (const status of ["preparing", "starting", "running"] as const) {
      const runtime = runtimeWithStatus(status, runId);
      expect(deriveCanInterruptRunningThread(true, runtime)).toBe(true);
    }

    expect(deriveCanInterruptRunningThread(false, runtimeWithStatus("running", runId))).toBe(false);

    expect(derivePhase(runtimeWithStatus("queued"))).toBe("connecting");
    expect(deriveCanInterruptRunningThread(true, runtimeWithStatus("queued"))).toBe(false);
    expect(deriveCanInterruptRunningThread(true, runtimeWithStatus("queued", runId))).toBe(true);

    expect(derivePhase(runtimeWithStatus("waiting"))).toBe("running");
    expect(deriveCanInterruptRunningThread(true, runtimeWithStatus("waiting"))).toBe(true);

    expect(deriveCanInterruptRunningThread(true, null)).toBe(false);
  });

  it("assigns run rollback to the turn-start message instead of a later steer", () => {
    const runId = RunId.make("run-steered");
    const turnStartMessageId = MessageId.make("message-turn-start");
    const steerMessageId = MessageId.make("message-steer");
    const assistantMessageId = MessageId.make("message-assistant");
    const messages: ChatMessage[] = [
      {
        id: turnStartMessageId,
        role: "user",
        text: "Start",
        runId,
        inputIntent: "turn_start",
        streaming: false,
        createdAt: "2026-06-20T00:00:00.000Z",
        updatedAt: "2026-06-20T00:00:00.000Z",
      },
      {
        id: steerMessageId,
        role: "user",
        text: "Steer",
        runId,
        inputIntent: "steer",
        streaming: false,
        createdAt: "2026-06-20T00:00:01.000Z",
        updatedAt: "2026-06-20T00:00:01.000Z",
      },
      {
        id: assistantMessageId,
        role: "assistant",
        text: "Done",
        runId,
        streaming: false,
        createdAt: "2026-06-20T00:00:02.000Z",
        updatedAt: "2026-06-20T00:00:02.000Z",
      },
    ];
    const timelineEntries: TimelineEntry[] = messages.map((message): TimelineEntry => ({
      id: message.id,
      kind: "message",
      createdAt: message.createdAt,
      message,
    }));

    const targets = deriveRevertTurnCountByUserMessageId({
      timelineEntries,
      threadStartCheckpointAvailable: true,
      checkpoints: [
        {
          runId,
          checkpointTurnCount: 1,
          checkpointRef: "checkpoint-run-1" as never,
          status: "ready",
          files: [],
          assistantMessageId,
          completedAt: "2026-06-20T00:00:03.000Z",
        },
      ],
    });

    expect([...targets]).toEqual([[turnStartMessageId, 0]]);
    expect(targets.has(steerMessageId)).toBe(false);
  });

  describe("revert targets after a rewind", () => {
    const runId = (ordinal: number) => RunId.make(`run-${ordinal}`);
    const turn = (ordinal: number): TimelineEntry[] =>
      (["user", "assistant"] as const).map((role) => {
        const id = MessageId.make(`${role}-${ordinal}`);
        const createdAt = `2026-06-20T00:00:0${ordinal}.000Z`;
        return {
          id,
          kind: "message",
          createdAt,
          message: {
            id,
            role,
            text: role,
            runId: runId(ordinal),
            ...(role === "user" ? { inputIntent: "turn_start" as const } : {}),
            streaming: false,
            createdAt,
            updatedAt: createdAt,
          },
        };
      });
    const checkpoint = (
      ordinal: number,
      status: "ready" | "missing" | "stale" | "error" = "ready",
    ) => ({
      runId: runId(ordinal),
      checkpointTurnCount: ordinal,
      checkpointRef: `checkpoint-${ordinal}` as never,
      status,
      files: [],
      assistantMessageId: MessageId.make(`assistant-${ordinal}`),
      completedAt: "2026-06-20T00:00:09.000Z",
    });
    const targets = (
      ordinals: ReadonlyArray<number>,
      checkpoints: ReadonlyArray<ReturnType<typeof checkpoint>>,
      options: { threadStartCheckpointAvailable?: boolean; unsettledRunId?: RunId } = {},
    ) =>
      Object.fromEntries(
        deriveRevertTurnCountByUserMessageId({
          timelineEntries: ordinals.flatMap(turn),
          checkpoints,
          threadStartCheckpointAvailable: options.threadStartCheckpointAvailable ?? true,
          unsettledRunId: options.unsettledRunId ?? null,
        }),
      );

    it("keeps rewound and stopped runs editable at the previous visible checkpoint", () => {
      // Runs 1 and 3 were rewound; run 5 stopped without capturing a checkpoint.
      expect(targets([2, 4, 5], [checkpoint(2), checkpoint(3, "stale"), checkpoint(4)])).toEqual({
        "user-2": 0,
        "user-4": 2,
        "user-5": 4,
      });
      expect(targets([2], [checkpoint(1, "stale")])).toEqual({ "user-2": 0 });
      // Without file snapshots, missing checkpoints still pin the conversation.
      expect(targets([1, 2], [checkpoint(1, "missing"), checkpoint(2, "missing")])).toEqual({
        "user-1": 0,
        "user-2": 1,
      });
      // A failed snapshot capture still pins the conversation; only file restore needs one.
      expect(targets([1, 2], [checkpoint(1, "error")])).toEqual({
        "user-1": 0,
        "user-2": 1,
      });
    });

    it("preserves a notification-only wake run while ignoring inherited and unrelated work", () => {
      const fixture = makeStreamingTimelineFixture();
      const first = fixture.visibleTurnItems[0]!;
      if (first.item.type !== "user_message") throw new Error("Expected a user message fixture.");
      const notification = {
        ...first,
        item: {
          ...first.item,
          id: TurnItemId.make("wake-item"),
          runId: runId(2),
          type: "notification" as const,
          source: { kind: "delegated_task" as const, taskIds: [NodeId.make("task-1")] },
          outcome: "unknown" as const,
          summary: "Delegated task finished",
        },
      };
      const inherited = {
        ...notification,
        visibility: "inherited" as const,
        sourceThreadId: ThreadId.make("parent-thread"),
        sourceItemId: TurnItemId.make("inherited-wake"),
        item: {
          ...notification.item,
          id: TurnItemId.make("inherited-wake"),
          threadId: ThreadId.make("parent-thread"),
          runId: runId(7),
        },
      };
      const work: TimelineEntry = {
        id: "background-work",
        kind: "work",
        createdAt: "2026-06-20T00:00:02.000Z",
        entry: {
          id: "background-work",
          createdAt: "2026-06-20T00:00:02.000Z",
          runId: runId(8),
          itemType: "command_execution",
          label: "Background work",
          tone: "tool",
        },
      };

      expect(
        Object.fromEntries(
          deriveRevertTurnCountByUserMessageId({
            timelineEntries: [
              ...turn(1),
              ...deriveTimelineEntriesFromVisibleTurnItems({
                visibleTurnItems: [notification, inherited],
                optimisticMessages: [],
              }),
              work,
              ...turn(3),
            ],
            checkpoints: [
              checkpoint(1),
              checkpoint(2),
              checkpoint(3),
              checkpoint(7),
              checkpoint(8),
            ],
            threadStartCheckpointAvailable: true,
          }),
        ),
      ).toEqual({ "user-1": 0, "user-3": 2 });
    });

    it("hides edit when the predecessor is unavailable or the run is unsettled", () => {
      expect(targets([1, 2], [checkpoint(2)])).toEqual({ "user-1": 0 });
      expect(targets([1, 2], [checkpoint(1, "stale"), checkpoint(2)])).toEqual({ "user-1": 0 });
      // Earlier history is paged out, so the first loaded run's predecessor is unknown.
      expect(
        targets([4, 5], [checkpoint(4), checkpoint(5)], { threadStartCheckpointAvailable: false }),
      ).toEqual({ "user-5": 4 });
      expect(targets([1, 2], [checkpoint(1), checkpoint(2)], { unsettledRunId: runId(2) })).toEqual(
        { "user-1": 0 },
      );
    });

    it("hides edit for the first run after a history gap until its predecessor loads", () => {
      const prompt = makeStreamingTimelineFixture().visibleTurnItems[0]!;
      if (prompt.item.type !== "user_message") throw new Error("Expected a user message fixture.");
      const item = prompt.item;
      const userRow = (ordinal: number) => {
        const id = TurnItemId.make(`prompt-${ordinal}`);
        return {
          ...prompt,
          position: ordinal,
          sourceItemId: id,
          item: {
            ...item,
            id,
            ordinal,
            runId: runId(ordinal),
            messageId: MessageId.make(`user-${ordinal}`),
          },
        };
      };
      const rewindTargets = (ordinals: number[], hasGap: boolean) =>
        Object.fromEntries(
          deriveRevertTurnCountByUserMessageId({
            timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
              visibleTurnItems: ordinals.map(userRow),
              optimisticMessages: [],
            }),
            checkpoints: [checkpoint(1), checkpoint(99), checkpoint(100)],
            historyGaps: hasGap ? [{ seamItemId: "prompt-100", ordinal: 100 }] : undefined,
            threadStartCheckpointAvailable: true,
            availableRevertTurnCounts: new Map([
              [null, 0],
              [runId(1), 1],
              [runId(99), 99],
              [runId(100), 100],
            ]),
          }),
        );
      expect(rewindTargets([1, 100, 101], true)).toEqual({ "user-1": 0, "user-101": 100 });
      expect(rewindTargets([1, 99, 100, 101], false)["user-100"]).toBe(99);
    });

    it("can edit a cancelled run but cannot target its checkpoint without a provider turn", () => {
      expect(
        Object.fromEntries(
          deriveRevertTurnCountByUserMessageId({
            timelineEntries: [1, 2, 3].flatMap(turn),
            checkpoints: [checkpoint(1), checkpoint(2), checkpoint(3)],
            threadStartCheckpointAvailable: true,
            availableRevertTurnCounts: new Map([
              [null, 0],
              [runId(1), 1],
            ]),
          }),
        ),
      ).toEqual({ "user-1": 0, "user-2": 1 });
    });

    it("never rewinds to a tracked repository's checkpoint", () => {
      const now = DateTime.makeUnsafe("2026-11-10T00:00:00.000Z");
      const entry = (id: string, scope: string, ordinal: number, appRunOrdinal: number | null) => ({
        id: CheckpointId.make(id),
        threadId: ThreadId.make("thread"),
        scopeId: CheckpointScopeId.make(scope),
        runId: null,
        nodeId: NodeId.make("node"),
        parentCheckpointId: null,
        ordinalWithinScope: ordinal,
        appRunOrdinal,
        ref: CheckpointRef.make(`refs/t3/${id}`),
        status: "ready" as const,
        files: [],
        capturedAt: now,
      });
      const projection = {
        checkpoints: [
          entry("root-start", "root", 0, null),
          entry("api-start", "api", 0, null),
          entry("root-1", "root", 1, 1),
        ],
        checkpointScopes: [
          {
            id: CheckpointScopeId.make("api"),
            threadId: ThreadId.make("thread"),
            runId: null,
            nodeId: NodeId.make("node"),
            parentScopeId: CheckpointScopeId.make("root"),
            providerThreadId: null,
            kind: "manual" as const,
            ordinalWithinParent: 1,
            advancesAppRunCount: false,
            cwd: "/work/api",
            repositoryPath: "/work/api",
            createdAt: now,
          },
        ],
      };
      expect(findRevertCheckpoint(projection, 0)?.id).toBe("root-start");
      expect(findRevertCheckpoint(projection, 1)?.id).toBe("root-1");
      expect(findRevertCheckpoint(null, 0)).toBeUndefined();
    });

    it("leaves inherited history uneditable and restores the first local run to thread start", () => {
      const fixture = makeStreamingTimelineFixture();
      const inheritedEntries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: fixture.visibleTurnItems
          .filter(({ item }) => item.runId === fixture.historyRunId)
          .map((item) => ({ ...item, visibility: "inherited" as const })),
        optimisticMessages: [],
      });
      expect(
        Object.fromEntries(
          deriveRevertTurnCountByUserMessageId({
            timelineEntries: [...inheritedEntries, ...turn(2)],
            checkpoints: [{ ...checkpoint(7), runId: fixture.historyRunId }, checkpoint(2)],
            threadStartCheckpointAvailable: true,
          }),
        ),
      ).toEqual({ "user-2": 0 });
    });
  });

  it("uses visible turn item order and keeps provider errors in the work log", () => {
    const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
    const threadId = ThreadId.make("thread-visible");
    const runId = RunId.make("run-visible");
    const base = (id: string, ordinal: number) => ({
      id: TurnItemId.make(id),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const userItem = {
      ...base("item-user", 0),
      type: "user_message" as const,
      messageId: MessageId.make("message-user"),
      inputIntent: "turn_start" as const,
      text: "Start",
      attachments: [],
      createdBy: "user" as const,
      creationSource: "web" as const,
    } satisfies OrchestrationV2TurnItem;
    const requestItem = {
      ...base("item-interrupt-request", 1),
      type: "run_interrupt_request" as const,
      message: "Stopping",
    } satisfies OrchestrationV2TurnItem;
    const commandItem = {
      ...base("item-command", 2),
      type: "command_execution" as const,
      input: "sleep 1",
      output: "done",
      exitCode: 0,
    } satisfies OrchestrationV2TurnItem;
    const resultItem = {
      ...base("item-interrupt-result", 3),
      type: "run_interrupt_result" as const,
      message: "Stopped",
    } satisfies OrchestrationV2TurnItem;
    const todoItem = {
      ...base("item-todo", 4),
      type: "todo_list" as const,
      planId: PlanId.make("plan-visible"),
      explanation: "Show task updates where the agent wrote them",
      steps: [
        { id: "step-1", text: "First", status: "completed" as const },
        { id: "step-2", text: "Second", status: "pending" as const },
      ],
    } satisfies OrchestrationV2TurnItem;
    const errorItem = {
      ...base("item-error", 5),
      status: "failed" as const,
      type: "error" as const,
      failure: {
        class: "validation_error" as const,
        message: "Invalid reasoning effort.",
        code: "invalid_request",
        retryable: false,
      },
    } satisfies OrchestrationV2TurnItem;
    const threadCreatedItem = {
      ...base("item-thread-created", 6),
      type: "thread_created" as const,
      title: "Follow-up thread",
      targetThreadId: ThreadId.make("thread-follow-up"),
      targetRunId: RunId.make("run-follow-up"),
      targetProviderInstanceId: ProviderInstanceId.make("claude-default"),
      targetModel: "claude-sonnet-4-6",
    } satisfies OrchestrationV2TurnItem;
    const workspacePreparationItem = {
      ...base("item-workspace-preparation", 7),
      type: "command_execution" as const,
      title: "Workspace ready",
      input: "Preparing workspace",
      output: "Workspace preparation completed.",
      exitCode: 0,
    } satisfies OrchestrationV2TurnItem;
    const visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = [
      userItem,
      requestItem,
      commandItem,
      resultItem,
      todoItem,
      errorItem,
      threadCreatedItem,
      workspacePreparationItem,
    ].map((item, position) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    }));

    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems,
      optimisticMessages: [],
    });

    expect(entries.map((entry) => [entry.kind, entry.id])).toEqual([
      ["message", userItem.messageId],
      ["event", requestItem.id],
      ["work", commandItem.id],
      ["event", resultItem.id],
      ["work", todoItem.id],
      ["work", errorItem.id],
      ["work", threadCreatedItem.id],
    ]);
    const commandEntry = entries[2];
    const userEntry = entries[0];
    expect(userEntry?.kind).toBe("message");
    if (userEntry?.kind === "message") {
      expect(userEntry.projectedItem).toBe(visibleTurnItems[0]);
      expect(userEntry.message.inputIntent).toBe("turn_start");
      expect(userEntry.message.createdBy).toBe("user");
      expect(userEntry.message.creationSource).toBe("web");
    }
    expect(commandEntry?.kind).toBe("work");
    if (commandEntry?.kind === "work") {
      expect(commandEntry.entry.projectedItem).toBe(visibleTurnItems[2]);
      expect(commandEntry.entry.structuredPayload).toBe(commandItem);
      expect(commandEntry.entry.command).toBe(commandItem.input);
      expect(commandEntry.entry.detail).toBeUndefined();
    }
    const errorEntry = entries[5];
    expect(errorEntry?.kind).toBe("work");
    if (errorEntry?.kind === "work") {
      expect(errorEntry.entry.projectedItem).toBe(visibleTurnItems[5]);
      expect(errorEntry.entry.label).toBe("Provider error");
      expect(errorEntry.entry.detail).toBe("Invalid reasoning effort.");
      expect(errorEntry.entry.tone).toBe("info");
      expect(errorEntry.entry.toolLifecycleStatus).toBe("failed");
    }
    const threadCreatedEntry = entries[6];
    expect(threadCreatedEntry?.kind).toBe("work");
    if (threadCreatedEntry?.kind === "work") {
      expect(threadCreatedEntry.entry.projectedItem?.item.type).toBe("thread_created");
    }
    expect(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          {
            ...visibleTurnItems.at(-1)!,
            item: {
              ...workspacePreparationItem,
              deferredWork: { cursor: "work-page", itemCount: 100, lastOrdinal: 107 },
            },
          },
        ],
        optimisticMessages: [],
      }).map((entry) => entry.id),
    ).toEqual([workspacePreparationItem.id]);
  });

  it("waits for a dispatched turn item before adding queued input to the timeline", () => {
    const projection = makeThreadProjectionFixture();
    const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
    const runId = RunId.make("run-dispatched-queued");
    const messageId = MessageId.make("message-dispatched-queued");
    const optimisticMessage = {
      id: messageId,
      role: "user" as const,
      text: "Queued input",
      runId: null,
      inputIntent: "queued_turn" as const,
      streaming: false,
      createdAt: DateTime.formatIso(now),
      updatedAt: DateTime.formatIso(now),
    };

    expect(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [],
        optimisticMessages: [optimisticMessage],
      }),
    ).toEqual([]);

    const dispatchedItem = {
      id: TurnItemId.make("item-dispatched-queued"),
      threadId: projection.thread.id,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 200,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_message" as const,
      messageId,
      inputIntent: "turn_start" as const,
      text: "Queued input",
      attachments: [],
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      scheduledTaskId: ScheduledTaskId.make("task-queued"),
      senderThreadId: ThreadId.make("thread-agent-sender"),
    } satisfies OrchestrationV2TurnItem;
    for (const inputIntent of [
      "queued_turn",
      "turn_start",
      "steer",
      "promoted_queued_to_steer",
    ] as const) {
      expect(
        deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: projection.thread.id,
              sourceItemId: dispatchedItem.id,
              item: { ...dispatchedItem, inputIntent, status: "pending" },
            },
          ],
          optimisticMessages: [],
        }),
      ).toHaveLength(inputIntent === "queued_turn" ? 0 : 1);
    }
    const promotedEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: projection.thread.id,
          sourceItemId: dispatchedItem.id,
          item: dispatchedItem,
        },
      ],
      optimisticMessages: [optimisticMessage],
    });
    expect(promotedEntries.map((entry) => entry.id)).toEqual([messageId]);
    expect(promotedEntries[0]?.kind).toBe("message");
    if (promotedEntries[0]?.kind === "message") {
      expect(promotedEntries[0].message.inputIntent).toBe("turn_start");
      expect(promotedEntries[0].message.scheduledTaskId).toBe("task-queued");
      expect(promotedEntries[0].message.senderThreadId).toBe("thread-agent-sender");
    }
  });

  it("anchors feedback before later committed turns without reordering canonical history", () => {
    const threadId = ThreadId.make("thread-feedback-order");
    const messageItem = (input: {
      readonly id: string;
      readonly role: "user" | "assistant";
      readonly createdAt: string;
      readonly ordinal: number;
    }): OrchestrationV2TurnItem => {
      const timestamp = DateTime.makeUnsafe(input.createdAt);
      const common = {
        id: TurnItemId.make(`item-${input.id}`),
        threadId,
        runId: RunId.make(`run-${input.ordinal}`),
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: input.ordinal,
        status: "completed" as const,
        title: null,
        startedAt: timestamp,
        completedAt: timestamp,
        updatedAt: timestamp,
        messageId: MessageId.make(input.id),
        text: input.id,
      };
      return input.role === "user"
        ? {
            ...common,
            type: "user_message",
            inputIntent: "turn_start",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          }
        : { ...common, type: "assistant_message", streaming: false };
    };
    const canonicalItems = [
      messageItem({ id: "old-user", role: "user", createdAt: "2026-08-29T00:00:01Z", ordinal: 1 }),
      messageItem({
        id: "old-assistant",
        role: "assistant",
        createdAt: "2026-08-29T00:00:02Z",
        ordinal: 2,
      }),
      messageItem({
        id: "later-user",
        role: "user",
        createdAt: "2026-08-29T00:00:05Z",
        ordinal: 3,
      }),
      messageItem({
        id: "later-assistant",
        role: "assistant",
        createdAt: "2026-08-29T00:00:04Z",
        ordinal: 4,
      }),
    ];
    const visibleTurnItems = canonicalItems.map((item, position) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    }));
    const feedback = (id: string, role: "user" | "assistant"): ChatMessage => ({
      id: MessageId.make(id),
      role,
      text: id,
      runId: null,
      streaming: false,
      createdAt: "2026-08-29T00:00:03Z",
      updatedAt: "2026-08-29T00:00:03Z",
    });
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems,
      anchoredMessages: [
        feedback("feedback-user", "user"),
        feedback("feedback-assistant", "assistant"),
        feedback("later-user", "user"),
      ],
      optimisticMessages: [
        { ...feedback("optimistic-user", "user"), createdAt: "2026-08-29T00:00:00Z" },
      ],
    });

    expect(entries.map((entry) => entry.id)).toEqual([
      "old-user",
      "old-assistant",
      "feedback-user",
      "feedback-assistant",
      "later-user",
      "later-assistant",
      "optimistic-user",
    ]);
    expect(
      entries
        .filter((entry) => entry.id.startsWith("feedback-"))
        .every((entry) => entry.kind === "message" && entry.projectedItem === undefined),
    ).toBe(true);
  });

  it("uses projected plan status and file contents in timeline entries", () => {
    const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
    const threadId = ThreadId.make("thread-timeline-artifacts");
    const runId = RunId.make("run-timeline-artifacts");
    const nodeId = NodeId.make("node-timeline-artifacts");
    const planId = PlanId.make("plan-timeline-artifacts");
    const base = {
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const planItem = {
      ...base,
      id: TurnItemId.make("item-proposed-plan"),
      ordinal: 0,
      type: "proposed_plan" as const,
      planId,
      markdown: "Finished plan",
      streaming: false,
    } satisfies OrchestrationV2TurnItem;
    const fileItem = {
      ...base,
      id: TurnItemId.make("item-file-change"),
      ordinal: 1,
      type: "file_change" as const,
      fileName: "src/example.ts",
      newStr: "export const answer = 42;\n",
    } satisfies OrchestrationV2TurnItem;
    const visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = [
      planItem,
      fileItem,
    ].map((item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    }));

    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems,
      optimisticMessages: [],
      plans: [
        {
          id: planId,
          threadId,
          runId,
          nodeId,
          kind: "proposed_plan",
          markdown: "",
          status: "completed",
          detailInTurnItem: true,
        },
      ],
    });

    expect(entries[0]?.kind).toBe("proposed-plan");
    if (entries[0]?.kind === "proposed-plan") {
      expect(entries[0].proposedPlan.status).toBe("completed");
      expect(entries[0].proposedPlan.planMarkdown).toBe("Finished plan");
    }
    expect(entries[1]?.kind).toBe("work");
    if (entries[1]?.kind === "work") {
      expect(entries[1].entry.detail).toBeUndefined();
      expect(entries[1].entry.changedFiles).toEqual([fileItem.fileName]);
    }
  });

  it("resolves attempt identity through V2 execution nodes", () => {
    const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
    const threadId = ThreadId.make("thread-attempts");
    const runId = RunId.make("run-steered");
    const supersededRootNodeId = NodeId.make("node-attempt-1-root");
    const supersededChildNodeId = NodeId.make("node-attempt-1-child");
    const activeRootNodeId = NodeId.make("node-attempt-2-root");
    const supersededAttemptId = RunAttemptId.make("attempt-1");
    const activeAttemptId = RunAttemptId.make("attempt-2");
    const providerInstanceId = ProviderInstanceId.make("codex-default");
    const providerThreadId = ProviderThreadId.make("provider-thread-attempts");
    const attempts: ReadonlyArray<OrchestrationV2RunAttempt> = [
      {
        id: supersededAttemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: supersededRootNodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "superseded",
        startedAt: now,
        completedAt: now,
      },
      {
        id: activeAttemptId,
        runId,
        attemptOrdinal: 2,
        rootNodeId: activeRootNodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "steering_restart",
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    ];
    const node = (
      id: OrchestrationV2ExecutionNode["id"],
      rootNodeId: OrchestrationV2ExecutionNode["rootNodeId"],
      parentNodeId: OrchestrationV2ExecutionNode["parentNodeId"],
    ): OrchestrationV2ExecutionNode => ({
      id,
      threadId,
      runId,
      parentNodeId,
      rootNodeId,
      kind: id === rootNodeId ? "root_turn" : "assistant_message",
      status: "running",
      countsForRun: true,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    });
    const nodes = [
      node(supersededRootNodeId, supersededRootNodeId, null),
      node(supersededChildNodeId, supersededRootNodeId, supersededRootNodeId),
      node(activeRootNodeId, activeRootNodeId, null),
    ];
    const assistantItem = (
      id: string,
      messageId: string,
      nodeId: NodeId,
      text: string,
      ordinal: number,
    ): OrchestrationV2TurnItem => ({
      id: TurnItemId.make(id),
      threadId,
      runId,
      nodeId,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "running",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "assistant_message",
      messageId: MessageId.make(messageId),
      text,
      streaming: true,
    });
    const items = [
      assistantItem(
        "item-superseded",
        "message-superseded",
        supersededChildNodeId,
        "Partial old response",
        0,
      ),
      assistantItem("item-active", "message-active", activeRootNodeId, "Current response", 1),
    ];
    const visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = items.map(
      (item, position) => ({
        position,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      }),
    );

    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems,
      optimisticMessages: [],
      attempts,
      nodes,
    });

    expect(entries.map((entry) => [entry.attempt?.id, entry.attempt?.status])).toEqual([
      [supersededAttemptId, "superseded"],
      [activeAttemptId, "running"],
    ]);
    const input = { visibleTurnItems, optimisticMessages: [], attempts, nodes };
    const previous = deriveTimelineEntriesFromVisibleTurnItemsWithState(input);
    const nextInput = {
      ...input,
      attempts: attempts.map((attempt) =>
        attempt.id === activeAttemptId ? { ...attempt, status: "superseded" as const } : attempt,
      ),
    };
    const next = deriveTimelineEntriesFromVisibleTurnItemsWithState(nextInput, previous);
    expect(next.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(nextInput));
    expect(next.entries.at(-1)?.attempt?.status).toBe("superseded");
    expect(previous.entries.at(-1)?.attempt?.status).toBe("running");
  });
});

describe("native provider presentation in the v2 timeline", () => {
  const timestamp = DateTime.makeUnsafe("2026-09-04T12:00:00.000Z");
  const base = {
    id: TurnItemId.make("native-item"),
    threadId: ThreadId.make("native-thread"),
    runId: RunId.make("native-run"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed" as const,
    title: null,
    startedAt: timestamp,
    completedAt: timestamp,
    updatedAt: timestamp,
  };
  const visible = (item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem => ({
    position: 0,
    visibility: "local",
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  });

  it("groups commands across assistant text that settles as whitespace", () => {
    const first = visible({
      ...base,
      id: TurnItemId.make("first-command"),
      type: "command_execution",
      input: "printf first",
    });
    const last = visible({
      ...base,
      id: TurnItemId.make("second-command"),
      type: "command_execution",
      input: "printf second",
      status: "running",
      completedAt: null,
    });
    const message = {
      ...base,
      type: "assistant_message" as const,
      messageId: MessageId.make("assistant-separator"),
      text: "\n\n",
      streaming: false,
    };
    const previous = deriveTimelineEntriesFromVisibleTurnItemsWithState({
      visibleTurnItems: [
        first,
        visible({ ...message, streaming: true, status: "running", completedAt: null }),
        last,
      ],
      optimisticMessages: [],
    });
    expect(previous.entries.map((entry) => entry.kind)).toEqual(["work", "message", "work"]);

    const { entries } = deriveTimelineEntriesFromVisibleTurnItemsWithState(
      { visibleTurnItems: [first, visible(message), last], optimisticMessages: [] },
      previous,
    );
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      latestRun: {
        runId: base.runId,
        status: "running",
        startedAt: DateTime.formatIso(timestamp),
        completedAt: null,
      },
      isWorking: true,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.find((row) => row.kind === "work-live")).toMatchObject({
      groupedEntries: [{ id: first.item.id }, { id: last.item.id }],
    });
    expect(rows.some((row) => row.kind === "message")).toBe(false);
  });

  it.each(["showAll", "zen"] as const)(
    "keeps final reply boundaries while dropping redundant whitespace in %s",
    (toolCallVisibility) => {
      const reply = (id: string, text: string, phase?: "commentary" | "final_answer") =>
        visible({
          ...base,
          id: TurnItemId.make(id),
          type: "assistant_message",
          messageId: MessageId.make(id),
          text,
          streaming: false,
          ...(phase === undefined ? {} : { phase }),
        });
      const command = (id: string) =>
        visible({
          ...base,
          id: TurnItemId.make(id),
          type: "command_execution",
          input: "cat README.md",
        });
      const rowIds = (visibleTurnItems: OrchestrationV2ProjectedTurnItem[]) =>
        deriveMessagesTimelineRows({
          timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
            visibleTurnItems,
            optimisticMessages: [],
          }),
          toolCallVisibility,
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        }).flatMap((row) => (row.kind === "message" ? [row.id] : []));

      expect(
        rowIds([
          reply("progress", "I’ll inspect the README."),
          command("readme-command"),
          reply("answer", "\n\n"),
        ]),
      ).toEqual(["answer"]);
      expect(
        rowIds([
          command("readme-command"),
          reply("progress", "Working on it.", "commentary"),
          reply("answer", "\n\n", "final_answer"),
        ]),
      ).toEqual(["answer"]);
      expect(
        rowIds([
          command("readme-command"),
          reply("answer", "All 42 records imported successfully."),
          reply("blank", "\n\n"),
          command("later-command"),
        ]),
      ).toEqual(["answer"]);
      expect(
        rowIds([
          command("readme-command"),
          reply("answer", "All 42 records imported successfully."),
          visible({
            ...base,
            id: TurnItemId.make("reasoning"),
            type: "reasoning",
            text: "Verifying the count mentally.",
            streaming: false,
          }),
          reply("blank", "\n\n"),
        ]),
      ).toEqual(["answer"]);
    },
  );

  it("keeps async answers in the question row, including incrementally appended replies", () => {
    const requestId = RuntimeRequestId.make("question");
    const question: OrchestrationV2TurnItem = {
      ...base,
      type: "user_input_request",
      requestId,
      questions: [],
      questionAnswer: { requestId, answers: { color: "Blue" }, attachmentsByQuestionId: {} },
    };
    const reply: OrchestrationV2TurnItem = {
      ...base,
      id: TurnItemId.make("answer"),
      type: "user_message",
      messageId: MessageId.make(`async-answer:${requestId}`),
      inputIntent: "steer",
      text: "Which color?\nBlue",
      createdBy: "user",
      creationSource: "server",
      attachments: [],
    };
    const input = { visibleTurnItems: [visible(question)], optimisticMessages: [] };
    const previous = deriveTimelineEntriesFromVisibleTurnItemsWithState(input);
    const nextInput = { ...input, visibleTurnItems: [...input.visibleTurnItems, visible(reply)] };
    const next = deriveTimelineEntriesFromVisibleTurnItemsWithState(nextInput, previous);
    expect(next.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(nextInput));
    expect(next.entries).toHaveLength(1);
    const replyFirst = { ...input, visibleTurnItems: [visible(reply)] };
    const replyProjection = deriveTimelineEntriesFromVisibleTurnItemsWithState(replyFirst);
    const questionAfterReply = {
      ...input,
      visibleTurnItems: [...replyFirst.visibleTurnItems, visible(question)],
    };
    expect(
      deriveTimelineEntriesFromVisibleTurnItemsWithState(questionAfterReply, replyProjection)
        .entries,
    ).toEqual(deriveTimelineEntriesFromVisibleTurnItems(questionAfterReply));

    expect(next.entries[0]).toMatchObject({
      kind: "work",
      entry: { questionAnswer: question.questionAnswer },
    });
    expect(
      deriveTimelineEntriesFromVisibleTurnItems({ ...input, visibleTurnItems: [visible(reply)] })[0]
        ?.kind,
    ).toBe("message");
  });

  it("excludes checkpoint-only work from the timeline", () => {
    const message: OrchestrationV2TurnItem = {
      ...base,
      type: "assistant_message",
      messageId: MessageId.make("done"),
      text: "Done",
      streaming: false,
    };
    const checkpoint: OrchestrationV2TurnItem = {
      ...base,
      id: TurnItemId.make("checkpoint"),
      type: "checkpoint",
      checkpointId: CheckpointId.make("checkpoint"),
      scopeId: CheckpointScopeId.make("scope"),
      files: [],
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [visible(message), visible(checkpoint)],
      optimisticMessages: [],
    });
    expect(entries.map((entry) => entry.kind)).toEqual(["message"]);
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      latestRun: {
        runId: base.runId,
        status: "completed",
        startedAt: DateTime.formatIso(timestamp),
        completedAt: DateTime.formatIso(timestamp),
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.map((row) => row.kind)).toEqual(["message"]);
  });

  it.each([{ exitCode: 2 }])(
    "keeps completed command failures visible without exposing output: %j",
    (result) => {
      const item = {
        ...base,
        type: "command_execution" as const,
        input: "foo",
        ...result,
      } satisfies OrchestrationV2TurnItem;
      const [entry] = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [visible(item)],
        optimisticMessages: [],
      });
      if (entry?.kind !== "work") throw new Error("Expected a command work entry");

      expect(entry.entry.detail).toBeUndefined();
      expect(entry.entry.command).toBe("foo");
      expect(entry.entry.toolLifecycleStatus).toBe("completed");
      expect(workEntryDisplayIndicatesToolFailure(entry.entry)).toBe(true);
      expect(workEntryIndicatesToolSuccess(entry.entry)).toBe(false);
    },
  );
});

describe("HTML renders in the timeline", () => {
  const runId = RunId.make("render-run");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-09-04T12:00:${String(second).padStart(2, "0")}.000Z`);
  const base = (id: string, second: number) => ({
    id: TurnItemId.make(id),
    threadId: ThreadId.make("render-thread"),
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: second,
    status: "completed" as const,
    title: null,
    startedAt: at(second),
    completedAt: at(second),
    updatedAt: at(second),
  });
  const visible = (item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem => ({
    position: item.ordinal,
    visibility: "local",
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  });
  const htmlRender = { attachmentId: "render-thread-chart.html", title: "Chart", height: 420 };
  const renderCall = (
    status: OrchestrationV2TurnItem["status"],
    output?: unknown,
  ): OrchestrationV2TurnItem => ({
    ...base("render", 2),
    status,
    type: "dynamic_tool",
    toolName: "mcp__t3-code__html_render",
    input: { title: "Chart", height: 420 },
    ...(output === undefined ? {} : { output }),
  });
  const command = (id: string, second: number): OrchestrationV2TurnItem => ({
    ...base(id, second),
    type: "command_execution",
    input: "vp test run",
  });
  const turn = (render: OrchestrationV2TurnItem) => {
    const items: OrchestrationV2TurnItem[] = [
      {
        ...base("prompt", 0),
        type: "user_message",
        messageId: MessageId.make("prompt"),
        inputIntent: "turn_start",
        text: "Chart it",
        createdBy: "user",
        creationSource: "server",
        attachments: [],
      },
      command("before", 1),
      render,
      command("after", 3),
      {
        ...base("reply", 4),
        type: "assistant_message",
        messageId: MessageId.make("reply"),
        text: "Here it is.",
        streaming: false,
      },
    ];
    return deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: items.map(visible),
      optimisticMessages: [],
    });
  };
  const rowsFor = (entries: TimelineEntry[], expanded: boolean) =>
    deriveMessagesTimelineRows({
      timelineEntries: entries,
      latestRun: {
        runId,
        status: "completed",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: DateTime.formatIso(at(5)),
      },
      ...(expanded ? { expandedRunIds: new Set([runId]) } : {}),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    }).map((row) => row.kind);

  it("shows a completed render in place, above the reply, through the turn fold", () => {
    const entries = turn(
      renderCall("completed", { structuredContent: { htmlRender }, content: [] }),
    );
    expect(entries.find((entry) => entry.kind === "html-render")).toMatchObject({
      id: "render",
      runId,
      htmlRender,
    });
    expect(rowsFor(entries, false)).toEqual(["message", "turn-fold", "html-render", "message"]);
    expect(rowsFor(entries, true)).toEqual([
      "message",
      "turn-fold",
      "work",
      "html-render",
      "work",
      "message",
    ]);
  });

  it("shows a sent message in place through the turn fold, and only once sent", () => {
    const sentMessage = "Draft reply:\n\n> Thanks, Thursday works.";
    const send = (
      status: OrchestrationV2TurnItem["status"],
      output?: unknown,
    ): OrchestrationV2TurnItem => ({
      ...base("render", 2),
      status,
      type: "dynamic_tool",
      toolName: "mcp__t3-code__send_to_user",
      input: { message: sentMessage },
      ...(output === undefined ? {} : { output }),
    });
    const entries = turn(send("completed", { structuredContent: { sentMessage }, content: [] }));
    expect(entries.find((entry) => entry.kind === "sent-message")).toMatchObject({
      id: "render",
      runId,
      text: sentMessage,
    });
    expect(rowsFor(entries, false)).toEqual(["message", "turn-fold", "sent-message", "message"]);
    expect(turn(send("running")).some((entry) => entry.kind === "sent-message")).toBe(false);
  });

  it("hosts a captured MCP app after its tool row, from any provider's tool", () => {
    const mcpApp = {
      attachmentId: "render-thread-app-html",
      server: "weather",
      tool: "get_weather",
      resourceUri: "ui://weather/dashboard",
    };
    const call = renderCall("completed", { t3McpApp: mcpApp, result: { content: [] } });
    const entries = turn(
      call.type === "dynamic_tool" ? { ...call, toolName: "weather.get_weather" } : call,
    );
    expect(entries.find((entry) => entry.kind === "mcp-app")).toMatchObject({
      id: "mcp-app:render",
      itemId: "render",
      mcpApp,
    });
    expect(rowsFor(entries, false)).toEqual(["message", "turn-fold", "mcp-app", "message"]);
  });

  it.each([
    ["errored", "completed", { structuredContent: { htmlRender }, isError: true }],
  ] as const)("keeps a %s call in the work log", (_label, status, output) => {
    const entries = turn(renderCall(status, output));
    expect(entries.some((entry) => entry.kind === "html-render")).toBe(false);
    expect(entries.find((entry) => entry.id === "render")?.kind).toBe("work");
  });
});

describe("incremental v2 timeline entries", () => {
  it("retains history and attachment previews through decoded streaming updates", () => {
    const fixture = makeStreamingTimelineFixture("Partial");
    const attachment = {
      type: "image" as const,
      id: "stream-image",
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 42,
    };
    const visibleTurnItems = fixture.visibleTurnItems.map((row) =>
      row.item.type === "assistant_message"
        ? { ...row, item: { ...row.item, attachments: [attachment] } }
        : row,
    );
    const input = {
      visibleTurnItems,
      optimisticMessages: [],
      attachmentUrlById: new Map([[attachment.id, "https://server.test/image"]]),
    };
    const previous = deriveTimelineEntriesFromVisibleTurnItemsWithState(input);
    Object.freeze(previous.entries);
    for (const entry of previous.entries) Object.freeze(entry);
    const last = visibleTurnItems.at(-1)!;
    if (last.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
    const nextItem = {
      ...last,
      item: {
        ...last.item,
        text: "Next token",
        attachments: [{ ...attachment }],
        startedAt: DateTime.makeUnsafe(fixture.time(7)),
        updatedAt: DateTime.makeUnsafe(fixture.time(8)),
      },
    };
    const nextInput = {
      ...input,
      visibleTurnItems: [...visibleTurnItems.slice(0, -1), nextItem],
      attachmentUrlById: new Map(input.attachmentUrlById),
    };
    const next = deriveTimelineEntriesFromVisibleTurnItemsWithState(nextInput, previous);
    expect(next.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(nextInput));
    for (const [index, entry] of previous.entries.slice(0, -1).entries()) {
      expect(next.entries[index]).toBe(entry);
    }
    const beforeMessage = previous.entries.at(-1)!;
    const nextMessage = next.entries.at(-1)!;
    if (beforeMessage.kind !== "message" || nextMessage.kind !== "message") {
      throw new Error("Expected assistant entries");
    }
    expect(nextMessage.message.attachments).toBe(beforeMessage.message.attachments);
    expect(nextMessage.projectedItem).toBe(nextItem);
    expect(nextMessage.message.text).toBe("Next token");
    expect(beforeMessage.message.text).toBe("Partial");

    const renewedInput = {
      ...nextInput,
      attachmentUrlById: new Map([[attachment.id, "https://renewed.test/image"]]),
    };
    const renewed = deriveTimelineEntriesFromVisibleTurnItemsWithState(renewedInput, next);
    expect(renewed.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(renewedInput));
    expect(renewed.entries.at(-1)).toMatchObject({
      message: { attachments: [{ previewUrl: "https://renewed.test/image" }] },
    });
    expect(nextMessage.message.attachments?.[0]).toMatchObject({
      previewUrl: "https://server.test/image",
    });
    const restoredInput = { ...renewedInput, attachmentUrlById: new Map<string, string>() };
    const restored = deriveTimelineEntriesFromVisibleTurnItemsWithState(restoredInput, renewed);
    expect(restored.entries.at(-1)).toMatchObject({ message: { attachments: [attachment] } });
    const restoredMessage = restored.entries.at(-1)!;
    if (restoredMessage.kind !== "message") throw new Error("Expected assistant entry");
    expect(restoredMessage.message.attachments?.[0]).not.toHaveProperty("previewUrl");
  });

  it("reuses exact unchanged work entries when a turn end rebuilds every entry", () => {
    const fixture = makeStreamingTimelineFixture("Partial");
    const notification: OrchestrationV2ProjectedTurnItem = {
      position: 2,
      visibility: "local",
      sourceThreadId: fixture.threadId,
      sourceItemId: TurnItemId.make("history-notification"),
      item: {
        ...fixture.base("history-notification", fixture.historyRunId, 2),
        type: "notification",
        source: { kind: "delegated_task", taskIds: [NodeId.make("task-1")] },
        outcome: "unknown",
        summary: "Delegated task finished",
      },
    };
    const visibleTurnItems = fixture.visibleTurnItems.toSpliced(2, 0, notification);
    const input = {
      visibleTurnItems,
      optimisticMessages: [],
      locale: "en-US",
    };
    const previous = deriveTimelineEntriesFromVisibleTurnItemsWithState(input);
    const settled = visibleTurnItems.map((row) => {
      if (row.item.type === "assistant_message" && row.item.streaming) {
        return { ...row, item: { ...row.item, streaming: false, status: "completed" as const } };
      }
      return row.item.id === "live-work" ? { ...row, item: { ...row.item } } : row;
    });
    const workEntry = (entries: ReadonlyArray<TimelineEntry>, id: string) => {
      const entry = entries.find((candidate) => candidate.id === id);
      if (entry?.kind !== "work") throw new Error(`Expected work entry ${id}`);
      return entry.entry;
    };

    const nextInput = { ...input, visibleTurnItems: settled };
    const next = deriveTimelineEntriesFromVisibleTurnItemsWithState(nextInput, previous);
    expect(next.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(nextInput));
    expect(workEntry(next.entries, "history-work")).toBe(
      workEntry(previous.entries, "history-work"),
    );
    expect(workEntry(next.entries, "history-notification")).toBe(
      workEntry(previous.entries, "history-notification"),
    );
    // A same-ID item with a new row is projected again, never matched by ID.
    expect(workEntry(next.entries, "live-work")).not.toBe(workEntry(previous.entries, "live-work"));

    const relocalizedInput = {
      ...nextInput,
      locale: "fr",
      visibleTurnItems: fixture.visibleTurnItems,
    };
    const relocalized = deriveTimelineEntriesFromVisibleTurnItemsWithState(relocalizedInput, next);
    expect(relocalized.entries).toEqual(
      deriveTimelineEntriesFromVisibleTurnItems(relocalizedInput),
    );
    expect(workEntry(relocalized.entries, "history-work")).not.toBe(
      workEntry(next.entries, "history-work"),
    );
  });

  it("appends committed items in canonical order even when their timestamps go backwards", () => {
    const fixture = makeStreamingTimelineFixture("Partial");
    const input = { visibleTurnItems: fixture.visibleTurnItems, optimisticMessages: [] };
    const previous = deriveTimelineEntriesFromVisibleTurnItemsWithState(input);
    const last = fixture.visibleTurnItems.at(-1)!;
    const appended = {
      ...last,
      position: last.position + 1,
      sourceItemId: TurnItemId.make("late-item"),
      item: {
        ...last.item,
        id: TurnItemId.make("late-item"),
        messageId: MessageId.make("late-message"),
        startedAt: DateTime.makeUnsafe(fixture.time(0)),
      },
    };
    const nextInput = { ...input, visibleTurnItems: [...input.visibleTurnItems, appended] };
    const next = deriveTimelineEntriesFromVisibleTurnItemsWithState(nextInput, previous);
    expect(next.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(nextInput));
    expect(next.entries.at(-1)).toMatchObject({ id: "late-message" });
    for (const [index, entry] of previous.entries.entries())
      expect(next.entries[index]).toBe(entry);
  });

  it.each(["completion", "provenance", "ordering", "attachment", "run"] as const)(
    "rebuilds entries for a %s change instead of retaining stale v2 metadata",
    (change) => {
      const fixture = makeStreamingTimelineFixture("Partial");
      const input = { visibleTurnItems: fixture.visibleTurnItems, optimisticMessages: [] };
      const previous = deriveTimelineEntriesFromVisibleTurnItemsWithState(input);
      const last = fixture.visibleTurnItems.at(-1)!;
      if (last.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
      const changed =
        change === "provenance"
          ? { ...last, sourceThreadId: ThreadId.make("inherited-thread") }
          : {
              ...last,
              item:
                change === "completion"
                  ? { ...last.item, streaming: false, status: "completed" as const }
                  : change === "ordering"
                    ? { ...last.item, startedAt: DateTime.makeUnsafe(fixture.time(0)) }
                    : change === "run"
                      ? { ...last.item, runId: fixture.historyRunId }
                      : {
                          ...last.item,
                          attachments: [
                            {
                              type: "image",
                              id: "new-image",
                              name: "new.png",
                              mimeType: "image/png",
                              sizeBytes: 42,
                            },
                          ],
                        },
            };
      const nextInput = {
        ...input,
        visibleTurnItems: [...input.visibleTurnItems.slice(0, -1), changed],
      };
      const next = deriveTimelineEntriesFromVisibleTurnItemsWithState(nextInput, previous);
      expect(next.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(nextInput));
      expect(next.entries.at(-1)).not.toBe(previous.entries.at(-1));
    },
  );

  it("deduplicates optimistic sends when committed items arrive and retains anchored ordering", () => {
    const fixture = makeStreamingTimelineFixture();
    const input = {
      visibleTurnItems: fixture.visibleTurnItems.slice(0, 3),
      optimisticMessages: [
        {
          id: MessageId.make("live-user"),
          runId: null,
          role: "user" as const,
          text: "Continue",
          streaming: false,
          createdAt: fixture.time(5),
          updatedAt: fixture.time(5),
        },
      ],
      anchoredMessages: [
        {
          id: MessageId.make("feedback"),
          runId: null,
          role: "assistant" as const,
          text: "Feedback received",
          streaming: false,
          createdAt: fixture.time(4),
          updatedAt: fixture.time(4),
        },
      ],
    };
    const previous = deriveTimelineEntriesFromVisibleTurnItemsWithState(input);
    const nextInput = { ...input, visibleTurnItems: fixture.visibleTurnItems };
    const next = deriveTimelineEntriesFromVisibleTurnItemsWithState(nextInput, previous);
    expect(next.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(nextInput));
    expect(next.entries.filter((entry) => entry.id === "live-user")).toHaveLength(1);
    expect(next.entries.map((entry) => entry.id)).toEqual([
      "history-user",
      "history-work",
      "history-assistant",
      "feedback",
      "live-user",
      "live-work",
      "live-assistant",
    ]);
  });

  it("keeps every other entry when streaming plan text changes", () => {
    const fixture = makeStreamingWorkTimelineFixture("proposed_plan");
    // Codex emits `plan.updated` with each delta, so the artifact array is rebuilt too.
    const plans = (markdown: string) => [streamingPlanArtifact(fixture, markdown, "active")];
    let input = {
      visibleTurnItems: withStreamedText(
        fixture.visibleTurnItems,
        fixture.streamingItemId,
        "Let",
        fixture.time(20),
      ),
      optimisticMessages: [],
      plans: plans("Let"),
    };
    let projection = deriveTimelineEntriesFromVisibleTurnItemsWithState(input);
    for (const [step, text] of ["Let me", "Let me check the tests"].entries()) {
      input = {
        visibleTurnItems: withStreamedText(
          input.visibleTurnItems,
          fixture.streamingItemId,
          text,
          fixture.time(21 + step),
        ),
        optimisticMessages: [],
        plans: plans(text),
      };
      const previous = projection;
      projection = deriveTimelineEntriesFromVisibleTurnItemsWithState(input, previous);
      expect(projection.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(input));
      for (const [index, entry] of previous.entries.entries()) {
        if (entry.id !== fixture.streamingItemId) expect(projection.entries[index]).toBe(entry);
      }
    }
  });

  it("rebuilds the plan entry when only its artifact status changes", () => {
    const fixture = makeStreamingWorkTimelineFixture("proposed_plan");
    const visibleTurnItems = withStreamedText(
      fixture.visibleTurnItems,
      fixture.streamingItemId,
      "Plan",
      fixture.time(20),
    );
    const previous = deriveTimelineEntriesFromVisibleTurnItemsWithState({
      visibleTurnItems,
      optimisticMessages: [],
      plans: [streamingPlanArtifact(fixture, "Plan", "active")],
    });
    const input = {
      visibleTurnItems,
      optimisticMessages: [],
      plans: [streamingPlanArtifact(fixture, "Plan", "superseded")],
    };
    const next = deriveTimelineEntriesFromVisibleTurnItemsWithState(input, previous);
    expect(next.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(input));
    expect(next.entries.find((entry) => entry.kind === "proposed-plan")).toMatchObject({
      proposedPlan: { status: "superseded" },
    });
  });
});

describe("image asset requests", () => {
  const image = {
    type: "image" as const,
    id: "image",
    name: "image.png",
    mimeType: "image/png",
    sizeBytes: 42,
  };

  it("requests the whole row's gallery and crops without signing local preview IDs", () => {
    const attachments = Object.freeze([
      image,
      { ...image, id: "second" },
      { ...image, id: "crop", name: "preview-annotation-1.png" },
      { ...image, id: "local", previewUrl: "blob:local" },
      { ...image, id: "inline", previewUrl: "data:image/png;base64,AA==" },
      { ...image, id: "provided", previewUrl: "https://preview.test/image" },
      { ...image, type: "file" as const, id: "file", mimeType: "application/pdf" },
      { ...image, type: "future", id: "unknown" },
      image,
    ]);

    expect(selectMessageImageResources(attachments)).toEqual([
      { _tag: "attachment", attachmentId: "image" },
      { _tag: "attachment", attachmentId: "second" },
      { _tag: "attachment", attachmentId: "crop" },
      { _tag: "attachment", attachmentId: "provided" },
    ]);
  });
});

it("renders automatic completion as a work entry instead of a user bubble", () => {
  const now = DateTime.makeUnsafe("2026-09-09T00:00:00Z");
  const item = {
    id: TurnItemId.make("wake-item"),
    threadId: ThreadId.make("parent"),
    runId: RunId.make("wake-run"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "notification" as const,
    source: { kind: "delegated_task" as const, taskIds: [NodeId.make("task-1")] },
    outcome: "unknown" as const,
    summary: "Delegated task finished",
  };
  const row = {
    item,
    position: 0,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
  };
  const entries = deriveTimelineEntriesFromVisibleTurnItems({
    optimisticMessages: [],
    visibleTurnItems: [row],
  });
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    kind: "work",
    entry: { label: "Delegated task finished", tone: "info", projectedItem: row },
  });
  expect(
    deriveTimelineEntriesFromVisibleTurnItems({
      optimisticMessages: [],
      visibleTurnItems: [
        {
          ...row,
          item: {
            ...item,
            type: "user_message",
            messageId: MessageId.make("wake-message"),
            createdBy: "agent" as const,
            creationSource: "server" as const,
            inputIntent: "turn_start" as const,
            attachments: [],
            text: "Delegated task node:task-1 reached a terminal state. Use task_status with taskId node:task-1 to read the result.",
          },
        },
      ],
    })[0]?.kind,
  ).toBe("message");
});

describe("findLatestTaskList", () => {
  const projection = makeThreadProjectionFixture();
  const runId = RunId.make("todo-run");
  const at = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
  const withRun = (status: OrchestrationV2Run["status"]) => ({
    ...projection,
    runs: [
      {
        id: runId,
        threadId: projection.thread.id,
        ordinal: 1,
        providerInstanceId: projection.thread.providerInstanceId,
        modelSelection: projection.thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("todo-user"),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: at,
        startedAt: at,
        completedAt: status === "running" ? null : at,
        checkpointId: null,
        contextHandoffId: null,
      } satisfies OrchestrationV2Run,
    ],
    plans: [
      {
        id: PlanId.make("todo-plan"),
        threadId: projection.thread.id,
        runId,
        nodeId: NodeId.make("todo-node"),
        kind: "todo_list",
        status: "active",
        steps: [
          { id: "1", text: "Say hello", status: "completed" },
          { id: "2", text: "Count to three", status: "running" },
          { id: "3", text: "Name a color", status: "pending" },
        ],
      } satisfies OrchestrationV2PlanArtifact,
    ],
  });
  const statuses = (status: OrchestrationV2Run["status"]) =>
    findLatestTaskList(withRun(status))?.steps.map((step) => step.status);

  it("keeps the running step while its run is active", () => {
    expect(statuses("running")).toEqual(["completed", "running", "pending"]);
  });

  it("stops showing a step as running once its run has ended", () => {
    expect(statuses("completed")).toEqual(["completed", "pending", "pending"]);
    expect(statuses("interrupted")).toEqual(["completed", "pending", "pending"]);
  });

  const withLaterRun = (reportedByRunId: RunId | undefined) => {
    const ended = withRun("completed");
    const laterRunId = RunId.make("todo-later-run");
    const [plan] = ended.plans;
    const projectionWithLaterRun: Parameters<typeof findLatestTaskList>[0] = {
      ...ended,
      runs: [...ended.runs, { ...ended.runs[0]!, id: laterRunId, ordinal: 2, status: "running" }],
      plans: [reportedByRunId === undefined ? plan! : { ...plan!, reportedByRunId }],
    };
    return findLatestTaskList(projectionWithLaterRun)?.steps.map((step) => step.status);
  };

  it("follows the run that reported the list, not the run that first wrote it", () => {
    expect(withLaterRun(RunId.make("todo-later-run"))).toEqual(["completed", "running", "pending"]);
  });

  it("stops a list its own ended run reported while an unrelated run works", () => {
    expect(withLaterRun(runId)).toEqual(["completed", "pending", "pending"]);
  });

  it("keeps a list from an older server live while any run is active", () => {
    expect(withLaterRun(undefined)).toEqual(["completed", "running", "pending"]);
  });
});
