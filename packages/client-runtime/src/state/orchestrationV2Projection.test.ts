import { describe, expect, it } from "vite-plus/test";
import {
  type ThreadPullRequestLink,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2Run,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  EventId,
  MessageId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  applyOrchestrationV2ProjectionEvent,
  applyOrchestrationV2ThreadTextDelta,
  getProjectionArrayReplacementIndex,
  restoreCachedProjectionVisibility,
} from "./orchestrationV2Projection.ts";

const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const threadId = ThreadId.make("thread-reducer");
const runId = RunId.make("run-reducer");
const run = {
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make("message-reducer"),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
} satisfies OrchestrationV2Run;

function commandItem(id: string, output = "done", ordinal = 1): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "command_execution",
    input: "pwd",
    output,
    exitCode: 0,
  };
}
const emptyProjection = {
  thread: {
    id: threadId,
    projectId: ProjectId.make("project-reducer"),
    title: "Reducer",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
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
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: now,
} as OrchestrationV2ThreadProjection;

describe("applyOrchestrationV2ProjectionEvent", () => {
  it("applies a compact PR sync without replacing other links or thread metadata", () => {
    const link = (number: number): ThreadPullRequestLink => ({
      host: "github.com",
      repository: "pingdotgg/t3code",
      number,
      url: `https://github.com/pingdotgg/t3code/pull/${number}`,
      source: "manual",
      linkedAt: DateTime.formatIso(now),
      snapshot: null,
      stack: null,
    });
    const links = [link(1), link(2)];
    const projection = {
      ...emptyProjection,
      thread: { ...emptyProjection.thread, pullRequests: links },
    };
    const updated = { ...links[1]!, source: "agent" as const };
    const later = DateTime.makeUnsafe("2026-06-20T01:00:00.000Z");
    const next = applyOrchestrationV2ProjectionEvent(projection, {
      id: "compact-sync" as OrchestrationV2DomainEvent["id"],
      type: "thread.pull-request-link-updated",
      threadId,
      occurredAt: later,
      payload: updated,
    });
    expect(next?.thread).toEqual({ ...projection.thread, pullRequests: [links[0], updated] });
    expect(next?.thread.pullRequests?.[0]).toBe(links[0]);
    expect(next?.updatedAt).toEqual(projection.updatedAt);
  });

  it.each([
    "thread.pull-request-synced",
    "thread.issue-synced",
    "thread.active-reordered",
  ] as const)("keeps the thread's activity time on %s", (type) => {
    const later = DateTime.makeUnsafe("2026-06-20T01:00:00.000Z");
    const next = applyOrchestrationV2ProjectionEvent(emptyProjection, {
      id: "background-sync" as OrchestrationV2DomainEvent["id"],
      type,
      threadId,
      occurredAt: later,
      payload: emptyProjection.thread,
    } as OrchestrationV2DomainEvent);
    expect(next?.updatedAt).toEqual(emptyProjection.thread.updatedAt);
  });

  it("keeps live token usage when the terminal provider turn omits it", () => {
    const providerTurnId = ProviderTurnId.make("provider-turn-reducer");
    const running = {
      id: providerTurnId,
      providerThreadId: ProviderThreadId.make("provider-thread-reducer"),
      nodeId: NodeId.make("provider-node-reducer"),
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: now,
      completedAt: null,
      tokenUsage: {
        usedTokens: 50_000,
        maxTokens: 200_000,
        updatedAt: "2026-08-29T00:00:00.000Z",
      },
    };
    const projection = { ...emptyProjection, providerTurns: [running] };
    const event = {
      id: "event-provider-turn-terminal",
      type: "provider-turn.updated",
      threadId,
      driver: "codex",
      occurredAt: now,
      payload: {
        ...running,
        status: "completed",
        completedAt: now,
        tokenUsage: undefined,
      },
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);

    expect(next?.providerTurns[0]?.status).toBe("completed");
    expect(next?.providerTurns[0]?.tokenUsage).toEqual(running.tokenUsage);
  });

  it("keeps the thread's activity time when recovery ends leftover work", () => {
    const item = { ...commandItem("item-stale"), status: "cancelled" as const };
    const next = applyOrchestrationV2ProjectionEvent(emptyProjection, {
      id: "recovery-cleanup" as OrchestrationV2DomainEvent["id"],
      type: "turn-item.updated",
      threadId,
      cleanup: true,
      occurredAt: DateTime.makeUnsafe("2026-06-20T01:00:00.000Z"),
      payload: item,
    });
    expect(next?.turnItems).toEqual([item]);
    expect(next?.updatedAt).toEqual(emptyProjection.updatedAt);
  });

  it("applies thread lifecycle payloads instead of leaving stale metadata", () => {
    const archivedAt = DateTime.makeUnsafe("2026-06-20T01:00:00.000Z");
    const event = {
      id: "event-archive",
      type: "thread.archived",
      threadId,
      occurredAt: archivedAt,
      payload: { ...emptyProjection.thread, archivedAt, updatedAt: archivedAt },
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(emptyProjection, event);
    expect(next?.thread.archivedAt).toEqual(archivedAt);
    expect(next?.updatedAt).toEqual(archivedAt);
  });

  it("preserves visible row identity when run updates do not change membership", () => {
    const item = commandItem("item-stable");
    const visibleTurnItems = [
      {
        position: 0,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      },
    ];
    const projection = {
      ...emptyProjection,
      runs: [run],
      turnItems: [item],
      visibleTurnItems,
    };
    const event = {
      id: "event-run-update",
      type: "run.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: { ...run, status: "completed" },
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    expect(next?.visibleTurnItems).toBe(visibleTurnItems);
    expect(next?.visibleTurnItems[0]).toBe(visibleTurnItems[0]);
  });

  it("replaces only the updated visible item and retains its deferred work cursor", () => {
    const deferredWork = { cursor: "remaining-work", itemCount: 100, lastOrdinal: 101 };
    const first = { ...commandItem("item-first", "first"), deferredWork };
    const second = commandItem("item-second", "second");
    const firstRow = {
      position: 0,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: first.id,
      item: first,
    };
    const secondRow = {
      position: 1,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: second.id,
      item: second,
    };
    const updated = commandItem("item-first", "streamed output");
    const projection = {
      ...emptyProjection,
      runs: [run],
      turnItems: [first, second],
      visibleTurnItems: [firstRow, secondRow],
    };
    const event = {
      id: "event-item-update",
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: updated,
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    expect(next?.visibleTurnItems[0]?.item.deferredWork).toEqual(deferredWork);
    expect(next?.visibleTurnItems).not.toBe(projection.visibleTurnItems);
    expect(next?.visibleTurnItems[0]).not.toBe(firstRow);
    expect(next?.visibleTurnItems[0]?.item).toEqual({ ...updated, deferredWork });
    expect(next?.visibleTurnItems[1]).toBe(secondRow);
  });

  it("inserts live turn items by authoritative ordinal", () => {
    const queuedFuture = commandItem("item-queued-future", "queued", 300);
    const activeAssistant = commandItem("item-active-assistant", "done", 201);
    const queuedRow = {
      position: 0,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: queuedFuture.id,
      item: queuedFuture,
    };
    const projection = {
      ...emptyProjection,
      runs: [run],
      turnItems: [queuedFuture],
      visibleTurnItems: [queuedRow],
    };
    const event = {
      id: "event-active-assistant",
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: activeAssistant,
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    expect(next?.visibleTurnItems.map((row) => row.item.id)).toEqual([
      activeAssistant.id,
      queuedFuture.id,
    ]);
    expect(next?.visibleTurnItems.map((row) => row.position)).toEqual([0, 1]);
  });

  it("moves an updated item to its new ordinal and renumbers the rows it passes", () => {
    const inherited = {
      ...commandItem("item-inherited", "parent", 0),
      threadId: ThreadId.make("parent"),
    };
    const items = [
      commandItem("item-a", "a", 1),
      commandItem("item-b", "b", 2),
      commandItem("item-c", "c", 2),
    ];
    const rows = [
      {
        position: 0,
        visibility: "inherited" as const,
        sourceThreadId: inherited.threadId,
        sourceItemId: inherited.id,
        item: inherited,
      },
      ...items.map((item, index) => ({
        position: index + 1,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      })),
    ];
    const moved = commandItem("item-a", "moved", 2);
    const next = applyOrchestrationV2ProjectionEvent(
      { ...emptyProjection, runs: [run], turnItems: items, visibleTurnItems: rows },
      {
        id: "event-move",
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: moved,
      } as OrchestrationV2DomainEvent,
    );

    // Equal ordinals order by id, so item-a stays ahead of item-b.
    expect(next?.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
      ["item-inherited", 0],
      ["item-a", 1],
      ["item-b", 2],
      ["item-c", 3],
    ]);
    expect(next?.visibleTurnItems[0]).toBe(rows[0]);
    expect(next?.visibleTurnItems[1]?.item).toBe(moved);
    expect(next?.turnItems.map((item) => item.id)).toEqual(["item-a", "item-b", "item-c"]);

    const later = commandItem("item-a", "later", 3);
    const last = applyOrchestrationV2ProjectionEvent(next, {
      id: "event-move-later",
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: later,
    } as OrchestrationV2DomainEvent);
    expect(last?.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
      ["item-inherited", 0],
      ["item-b", 1],
      ["item-c", 2],
      ["item-a", 3],
    ]);
    expect(last?.turnItems.at(0)).toBe(later);
  });

  describe("partial timeline", () => {
    const queuedRunId = RunId.make("run-queued");
    const steerRunId = RunId.make("run-steer");
    const queuedRun = { ...run, id: queuedRunId, ordinal: 2, status: "queued" } as const;
    const steerRun = { ...run, id: steerRunId, ordinal: 3, status: "completed" } as const;
    const runItem = (id: string, itemRunId: RunId, ordinal: number) => ({
      ...commandItem(id, id, ordinal),
      runId: itemRunId,
    });
    const windowOf = (
      runs: ReadonlyArray<OrchestrationV2Run>,
      items: ReadonlyArray<OrchestrationV2TurnItem>,
    ): OrchestrationV2ThreadProjection => ({
      ...emptyProjection,
      runs,
      turnItems: items,
      visibleTurnItems: items.map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      })),
    });
    const itemEvent = (payload: OrchestrationV2TurnItem) =>
      ({
        id: `event-${payload.id}`,
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload,
      }) as OrchestrationV2DomainEvent;
    const runEvent = (payload: OrchestrationV2Run) =>
      ({
        id: `event-${payload.id}-${payload.status}`,
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload,
      }) as OrchestrationV2DomainEvent;

    it("shows a queued run that starts after a newer steer raised the watermark", () => {
      const steerItems = [
        runItem("item-steer-user", steerRunId, 3_000_001),
        runItem("item-steer-reply", steerRunId, 3_000_002),
      ];
      let projection: OrchestrationV2ThreadProjection | null = windowOf(
        [run, queuedRun, steerRun],
        steerItems,
      );
      let latestLocalTurnOrdinal = 3_000_002;
      const queuedUser = runItem("item-queued-user", queuedRunId, 2_000_001);
      const queuedReply = runItem("item-queued-reply", queuedRunId, 2_000_002);
      for (const event of [
        itemEvent(queuedUser),
        runEvent({ ...queuedRun, status: "running" }),
        itemEvent(queuedReply),
        runEvent({ ...queuedRun, status: "completed" }),
      ]) {
        projection = applyOrchestrationV2ProjectionEvent(projection, event, {
          partialTimeline: true,
          latestLocalTurnOrdinal,
        });
        if (event.type === "turn-item.updated") {
          latestLocalTurnOrdinal = Math.max(latestLocalTurnOrdinal, event.payload.ordinal);
        }
      }

      expect(projection?.visibleTurnItems.map((row) => row.item.id)).toEqual([
        queuedUser.id,
        queuedReply.id,
        ...steerItems.map((item) => item.id),
      ]);
      expect(projection?.turnItems.map((item) => item.id)).toContain(queuedReply.id);
    });

    it("keeps a running run's item when the window starts after its earlier items", () => {
      const runningRun = { ...queuedRun, status: "running" } as const;
      const steerItems = [
        runItem("item-steer-user", steerRunId, 3_000_001),
        runItem("item-steer-reply", steerRunId, 3_000_002),
      ];
      const projection = windowOf([run, runningRun, steerRun], steerItems);
      const reply = runItem("item-running-reply", queuedRunId, 2_000_003);

      const next = applyOrchestrationV2ProjectionEvent(projection, itemEvent(reply), {
        partialTimeline: true,
        latestLocalTurnOrdinal: 3_000_002,
      });

      expect(next?.visibleTurnItems.map((row) => row.item.id)).toEqual([
        reply.id,
        ...steerItems.map((item) => item.id),
      ]);
    });

    it.each([
      { name: "keeps an item of a run already in the window", itemRunId: steerRunId, kept: true },
      { name: "drops an item of a finished run outside the window", itemRunId: runId, kept: false },
    ])("$name that arrives below the watermark", ({ itemRunId, kept }) => {
      const first = runItem("item-first", steerRunId, 3_000_001);
      const later = runItem("item-later", steerRunId, 3_000_003);
      const late = runItem("item-late", itemRunId, 3_000_002);
      const projection = windowOf([run, steerRun], [first, later]);

      const next = applyOrchestrationV2ProjectionEvent(projection, itemEvent(late), {
        partialTimeline: true,
        latestLocalTurnOrdinal: later.ordinal,
      });
      if (kept) {
        expect(next?.visibleTurnItems.map((row) => row.item.id)).toEqual([
          first.id,
          late.id,
          later.id,
        ]);
      } else {
        expect(next).toBe(projection);
      }
    });
  });

  it("hides a steer that fell back to the queue until its run starts", () => {
    const queuedRunId = RunId.make("run-requeued-steer");
    const queuedRun = {
      ...run,
      id: queuedRunId,
      ordinal: 2,
      status: "queued",
      startedAt: null,
    } as const;
    const reply = commandItem("item-reply", "reply", 102);
    const steer: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-steer"),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 101,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_message",
      messageId: MessageId.make("message-steer"),
      inputIntent: "steer",
      text: "steer",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    };
    const event = (type: "run.updated" | "turn-item.updated", payload: unknown) =>
      ({
        id: `event-${type}`,
        type,
        threadId,
        occurredAt: now,
        payload,
      }) as OrchestrationV2DomainEvent;
    const apply = (
      projection: OrchestrationV2ThreadProjection | null,
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      options?: Parameters<typeof applyOrchestrationV2ProjectionEvent>[2],
    ) =>
      events.reduce(
        (next, item) => applyOrchestrationV2ProjectionEvent(next, item, options),
        projection,
      );
    const visibleIds = (projection: OrchestrationV2ThreadProjection | null) =>
      projection?.visibleTurnItems.map((row) => row.item.id);

    const accepted = apply(emptyProjection, [
      event("run.updated", { ...run, status: "running" }),
      event("turn-item.updated", steer),
      event("turn-item.updated", reply),
    ]);
    expect(visibleIds(accepted)).toEqual([steer.id, reply.id]);

    const queuedSteer = event("turn-item.updated", {
      ...steer,
      runId: queuedRunId,
      inputIntent: "queued_turn",
      status: "pending",
      startedAt: null,
      completedAt: null,
    });
    const requeued = apply(accepted, [event("run.updated", queuedRun), queuedSteer]);
    expect(visibleIds(requeued)).toEqual([reply.id]);

    // Servers publish the start's user item and run update in either order.
    const starting = event("run.updated", { ...queuedRun, status: "starting" });
    const dispatchedSteer = event("turn-item.updated", {
      ...steer,
      runId: queuedRunId,
      inputIntent: "queued_turn",
    });
    expect(visibleIds(apply(requeued, [dispatchedSteer, starting]))).toEqual([steer.id, reply.id]);
    expect(visibleIds(apply(requeued, [starting, dispatchedSteer]))).toEqual([steer.id, reply.id]);
    const delivered = apply(requeued, [dispatchedSteer, starting])!;
    expect(restoreCachedProjectionVisibility(delivered)).toBe(delivered);
    const stale = {
      ...delivered,
      visibleTurnItems: [
        { ...delivered.visibleTurnItems[0]!, item: { ...steer, text: "old draft" } },
        delivered.visibleTurnItems[1]!,
      ],
    };
    expect(restoreCachedProjectionVisibility(stale)).toEqual(delivered);
    expect(
      restoreCachedProjectionVisibility({
        ...delivered,
        visibleTurnItems: requeued!.visibleTurnItems,
      }),
    ).toEqual(delivered);
    expect(restoreCachedProjectionVisibility(requeued!)).toBe(requeued);
    const cancelled = event("run.updated", { ...queuedRun, status: "cancelled" });
    expect(visibleIds(apply(requeued, [cancelled]))).toEqual([reply.id]);

    // A bounded snapshot taken while queued omits the hidden item, and the
    // newer reply puts it below the watermark.
    const bounded = {
      ...requeued!,
      turnItems: requeued!.turnItems.filter((item) => item.id !== steer.id),
    };
    const partial = { partialTimeline: true, latestLocalTurnOrdinal: reply.ordinal };
    const failed = event("run.updated", { ...queuedRun, status: "failed" });
    const failedSteer = event("turn-item.updated", {
      ...steer,
      runId: queuedRunId,
      inputIntent: "queued_turn",
      status: "failed",
      startedAt: null,
    });
    const retained = apply(bounded, [failedSteer], partial);
    expect(visibleIds(retained)).toEqual([reply.id]);
    expect(visibleIds(apply(retained, [failed], partial))).toEqual([steer.id, reply.id]);
    // Leaving the queue never invents an item the client did not receive.
    expect(visibleIds(apply(bounded, [failed], partial))).toEqual([reply.id]);
  });

  it("removes only hidden local items while preserving inherited rows", () => {
    const inherited = commandItem("item-inherited");
    const local = commandItem("item-local");
    const inheritedRow = {
      position: 0,
      visibility: "inherited" as const,
      sourceThreadId: ThreadId.make("thread-source"),
      sourceItemId: inherited.id,
      item: inherited,
    };
    const localRow = {
      position: 1,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: local.id,
      item: local,
    };
    const projection = {
      ...emptyProjection,
      runs: [run],
      turnItems: [local],
      visibleTurnItems: [inheritedRow, localRow],
    };
    const event = {
      id: "event-run-rollback",
      type: "run.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: { ...run, status: "rolled_back" },
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    expect(next?.visibleTurnItems).toEqual([inheritedRow]);
    expect(next?.visibleTurnItems[0]).toBe(inheritedRow);
  });
});

it("does not scan every row against every run for a streaming item update", () => {
  let runReads = 0;
  const runs = Array.from({ length: 100 }, (_, index) => ({
    ...run,
    get id() {
      runReads++;
      return RunId.make(`run-${index}`);
    },
  }));
  const items = Array.from({ length: 1000 }, (_, index) =>
    commandItem(`item-${index}`, "before", index),
  );
  const projection = {
    ...emptyProjection,
    runs,
    turnItems: items,
    visibleTurnItems: items.map((item, position) => ({
      item,
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
    })),
  };
  const payload = commandItem("item-999", "after", 999);
  const next = applyOrchestrationV2ProjectionEvent(projection, {
    id: "stream-update",
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload,
  } as OrchestrationV2DomainEvent);
  expect(next?.visibleTurnItems.at(-1)?.item).toBe(payload);
  expect(next?.visibleTurnItems[0]).toBe(projection.visibleTurnItems[0]);
  expect(runReads).toBeLessThanOrEqual(100);
});

it("does not scan ordering or positions for a streamed replacement", () => {
  const size = 100;
  let ordinalReads = 0;
  let positionReads = 0;
  const items = Array.from({ length: size }, (_, index) => ({
    ...commandItem(`item-${index}`, "before", index),
    get ordinal() {
      ordinalReads++;
      return index;
    },
  }));
  const rows = items.map((item, index) => ({
    item,
    get position() {
      positionReads++;
      return index;
    },
    visibility: "local" as const,
    sourceThreadId: threadId,
    sourceItemId: item.id,
  }));
  const payload = commandItem(`item-${size - 1}`, "after", size - 1);
  const next = applyOrchestrationV2ProjectionEvent(
    { ...emptyProjection, runs: [run], turnItems: items, visibleTurnItems: rows },
    {
      id: "stable-replacement",
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload,
    } as OrchestrationV2DomainEvent,
  );

  expect(ordinalReads).toBeLessThanOrEqual(2);
  expect(positionReads).toBeLessThanOrEqual(2);
  expect(next?.visibleTurnItems.at(-1)).toMatchObject({ item: payload, position: size - 1 });
  expect(next?.visibleTurnItems[0]).toBe(rows[0]);
  expect(items.at(-1)).toMatchObject({ output: "before" });
  expect(rows.at(-1)?.item).toBe(items.at(-1));
});

it("rechecks visibility when an existing item changes runs without changing ordinal", () => {
  const first = commandItem("item-first", "first", 1);
  const second = commandItem("item-second", "second", 2);
  const rolledBackRun = { ...run, id: RunId.make("rolled-back"), status: "rolled_back" as const };
  const projection = {
    ...emptyProjection,
    runs: [run, rolledBackRun],
    turnItems: [first, second],
    visibleTurnItems: [first, second].map((item, position) => ({
      item,
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
    })),
  };
  const update = (payload: OrchestrationV2TurnItem) =>
    ({
      id: "visibility-update",
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload,
    }) as OrchestrationV2DomainEvent;
  const hidden = applyOrchestrationV2ProjectionEvent(
    projection,
    update({
      ...first,
      runId: rolledBackRun.id,
    }),
  );
  expect(hidden?.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
    [second.id, 0],
  ]);
  const restored = applyOrchestrationV2ProjectionEvent(hidden, update(first));
  expect(restored?.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
    [first.id, 0],
    [second.id, 1],
  ]);
  expect(projection.visibleTurnItems[0]?.item).toBe(first);
});

function nodeOf(id: string, status: OrchestrationV2ExecutionNode["status"]) {
  return {
    id: NodeId.make(id),
    threadId,
    runId,
    parentNodeId: null,
    rootNodeId: NodeId.make("node-root"),
    kind: "tool_call",
    status,
    countsForRun: true,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: null,
  } satisfies OrchestrationV2ExecutionNode;
}

it("reads loaded history ids once while a long partial thread streams new work", () => {
  const size = 1000;
  const added = 20;
  let idReads = 0;
  const items = Array.from({ length: size }, (_, index) => {
    const item = commandItem(`item-${index}`, "before", index);
    return {
      ...item,
      get id() {
        idReads++;
        return item.id;
      },
    };
  });
  const nodes = Array.from({ length: size }, (_, index) => {
    const node = nodeOf(`node-${index}`, "completed");
    return {
      ...node,
      get id() {
        idReads++;
        return node.id;
      },
    };
  });
  const rows = items.map((item, position) => ({
    item,
    position,
    visibility: "local" as const,
    sourceThreadId: threadId,
    get sourceItemId() {
      idReads++;
      return TurnItemId.make(`item-${position}`);
    },
  }));
  let projection: OrchestrationV2ThreadProjection | null = {
    ...emptyProjection,
    runs: [{ ...run, status: "running" }],
    nodes,
    turnItems: items,
    visibleTurnItems: rows,
  };
  const apply = (event: Pick<OrchestrationV2DomainEvent, "type" | "payload">) => {
    projection = applyOrchestrationV2ProjectionEvent(
      projection,
      { id: "live", threadId, occurredAt: now, ...event } as OrchestrationV2DomainEvent,
      { partialTimeline: true, latestLocalTurnOrdinal: size - 1 },
    );
  };
  for (let index = size; index < size + added; index += 1) {
    const started = { ...commandItem(`item-${index}`, "", index), status: "running" as const };
    apply({ type: "turn-item.updated", payload: started });
    apply({ type: "node.updated", payload: nodeOf(`node-${index}`, "running") });
    apply({ type: "turn-item.updated", payload: commandItem(`item-${index}`, "done", index) });
    apply({ type: "node.updated", payload: nodeOf(`node-${index}`, "completed") });
  }

  expect(projection?.visibleTurnItems).toHaveLength(size + added);
  expect(projection?.nodes).toHaveLength(size + added);
  // Each new item still finds its visible position, which reads every row once.
  expect(idReads, "historical id reads").toBeLessThan(size * (added + 5));
});

it("matches a full scan for long entity and item arrays across appends, rebuilds and branches", () => {
  const size = 300;
  const nodes = [
    nodeOf("node-0", "pending"),
    ...Array.from({ length: size }, (_, index) => nodeOf(`node-${index}`, "completed")),
  ];
  const items = [
    commandItem("item-0", "duplicate"),
    ...Array.from({ length: size }, (_, index) => commandItem(`item-${index}`, "before", index)),
  ];
  const base = { ...emptyProjection, runs: [run], nodes, turnItems: items };
  const upsertFirst = <T extends { readonly id: unknown }>(list: ReadonlyArray<T>, entry: T) => {
    const index = list.findIndex((candidate) => candidate.id === entry.id);
    return index === -1 ? [...list, entry] : list.with(index, entry);
  };
  const upsertLast = <T extends { readonly id: unknown }>(list: ReadonlyArray<T>, entry: T) => {
    const index = list.findLastIndex((candidate) => candidate.id === entry.id);
    return index === -1 ? [...list, entry] : list.with(index, entry);
  };
  let step = 0;
  const update = (projection: OrchestrationV2ThreadProjection, target: number) => {
    step += 1;
    const node = nodeOf(`node-${target}`, "running");
    const item = commandItem(`item-${target}`, `v${step}`, target);
    let next = projection;
    for (const event of [
      { type: "node.updated", payload: node },
      { type: "turn-item.updated", payload: item },
    ]) {
      next = applyOrchestrationV2ProjectionEvent(next, {
        ...event,
        id: EventId.make(`event-${step}-${event.type}`),
        threadId,
        occurredAt: now,
      } as OrchestrationV2DomainEvent)!;
    }
    return { next, node, item };
  };
  let live: OrchestrationV2ThreadProjection = base;
  let expectedNodes: ReadonlyArray<OrchestrationV2ExecutionNode> = nodes;
  let expectedItems: ReadonlyArray<OrchestrationV2TurnItem> = items;
  const liveUpdate = (target: number) => {
    const { next, node, item } = update(live, target);
    live = next;
    expectedNodes = upsertFirst(expectedNodes, node);
    expectedItems = upsertLast(expectedItems, item);
  };
  const expectLive = () => {
    expect(live.nodes).toEqual(expectedNodes);
    expect(live.turnItems).toEqual(expectedItems);
  };

  // Duplicate ids: nodes replace the first match, turn items the last.
  liveUpdate(0);
  expectLive();
  // Appended ids are found past the indexed prefix, then after it is rebuilt.
  for (let target = size; target < size + 100; target += 1) liveUpdate(target);
  liveUpdate(size);
  expectLive();
  for (let target = size + 100; target < size + 140; target += 1) liveUpdate(target);
  expect(live.nodes.length - nodes.length).toBeGreaterThan(128);
  liveUpdate(size + 1);
  liveUpdate(0);
  expectLive();

  // A branch from the original base sees none of the live appends.
  for (const target of [0, size + 1]) {
    const { next, node, item } = update(base, target);
    expect(next.nodes).toEqual(upsertFirst(nodes, node));
    expect(next.turnItems).toEqual(upsertLast(items, item));
  }
});

it("restores deduped bodies from the records it already holds, also in a partial timeline", () => {
  const messageId = MessageId.make("message-deduped");
  const subagentId = NodeId.make("node-deduped");
  const reply = {
    ...commandItem("item-reply", "", 400),
    type: "assistant_message",
    messageId,
    text: "the full reply",
    streaming: false,
  } as unknown as OrchestrationV2TurnItem;
  const subagent = {
    id: subagentId,
    threadId,
    runId,
    parentNodeId: NodeId.make("node-root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "the task brief",
    title: null,
    model: null,
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  } as OrchestrationV2ThreadProjection["subagents"][number];
  const projection = {
    ...emptyProjection,
    runs: [run],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "assistant",
        text: "the full reply",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: now,
        updatedAt: now,
      },
    ],
    subagents: [subagent],
  } as OrchestrationV2ThreadProjection;
  const event = (type: string, payload: unknown) =>
    ({
      id: `event-${type}`,
      type,
      threadId,
      runId,
      occurredAt: now,
      payload,
    }) as OrchestrationV2DomainEvent;

  for (const options of [undefined, { partialTimeline: true, latestLocalTurnOrdinal: 300 }]) {
    const withReply = applyOrchestrationV2ProjectionEvent(
      projection,
      event("turn-item.updated", { ...reply, text: "", textOmitted: true }),
      options,
    );
    expect(withReply?.turnItems).toEqual([reply]);
    expect(withReply?.visibleTurnItems.map((row) => row.item)).toEqual([reply]);
  }
  const progressed = applyOrchestrationV2ProjectionEvent(
    projection,
    event("subagent.updated", { ...subagent, prompt: "", promptOmitted: true, progress: "step 2" }),
  );
  expect(progressed?.subagents).toEqual([{ ...subagent, progress: "step 2" }]);
});

describe("provider-thread.updated", () => {
  const providerThread = (
    id: string,
    overrides: Partial<OrchestrationV2ProviderThread> = {},
  ): OrchestrationV2ProviderThread =>
    ({
      id: ProviderThreadId.make(id),
      driver: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    }) as OrchestrationV2ProviderThread;
  const apply = (payload: unknown) =>
    applyOrchestrationV2ProjectionEvent(emptyProjection, {
      id: "event-provider-thread",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload,
    } as OrchestrationV2DomainEvent);

  it("moves the thread's active provider thread to the new one", () => {
    // The shell already knows the old thread, as it would after a provider switch.
    const projection = applyOrchestrationV2ProjectionEvent(emptyProjection, {
      id: "event-previous-thread",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThread("provider-thread-previous"),
    } as OrchestrationV2DomainEvent);
    expect(projection?.thread.activeProviderThreadId).toBe(
      ProviderThreadId.make("provider-thread-previous"),
    );

    const next = applyOrchestrationV2ProjectionEvent(projection, {
      id: "event-next-thread",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThread("provider-thread-next"),
    } as OrchestrationV2DomainEvent);
    expect(next?.thread.activeProviderThreadId).toBe(ProviderThreadId.make("provider-thread-next"));
  });

  it("keeps the active provider thread for queued placeholders and other threads", () => {
    const queued = apply(
      providerThread("provider-thread-queued", {
        status: "not_loaded",
        firstRunOrdinal: null,
        providerSessionId: null,
      }),
    );
    expect(queued?.thread.activeProviderThreadId).toBeNull();

    const foreign = apply(
      providerThread("provider-thread-foreign", { appThreadId: ThreadId.make("other-thread") }),
    );
    expect(foreign?.thread.activeProviderThreadId).toBeNull();
    expect(foreign?.providerThreads.map((thread) => thread.id)).toEqual([
      ProviderThreadId.make("provider-thread-foreign"),
    ]);
  });
});

describe("applyOrchestrationV2ThreadTextDelta", () => {
  const later = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");
  const laterStill = DateTime.makeUnsafe("2026-06-20T00:00:02.000Z");
  const messageId = MessageId.make("msg-delta");
  const replyId = TurnItemId.make("item-reply-delta");
  const reasoningId = TurnItemId.make("item-reasoning-delta");
  const planId = PlanId.make("plan-delta");
  const planItemId = TurnItemId.make("item-plan-delta");

  const streamingMessage: OrchestrationV2ConversationMessage = {
    id: messageId,
    threadId,
    runId,
    nodeId: null,
    role: "assistant",
    text: "Hel",
    attachments: [],
    streaming: true,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: now,
    updatedAt: now,
  };
  const streamingReply: OrchestrationV2TurnItem = {
    id: replyId,
    type: "assistant_message",
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    messageId,
    text: "Hel",
    streaming: true,
  };
  const streamingReasoning: OrchestrationV2TurnItem = {
    id: reasoningId,
    type: "reasoning",
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "running",
    title: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    text: "Think",
    streaming: true,
    deferredWork: { cursor: "work-1", itemCount: 5, lastOrdinal: 2 },
  };
  const streamingPlan: OrchestrationV2PlanArtifact = {
    id: planId,
    threadId,
    runId,
    nodeId: NodeId.make("node-plan"),
    status: "draft",
    kind: "proposed_plan",
    markdown: "# Plan",
  };
  const streamingPlanItem: OrchestrationV2TurnItem = {
    id: planItemId,
    type: "proposed_plan",
    threadId,
    runId,
    nodeId: NodeId.make("node-plan"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 3,
    status: "running",
    title: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    planId,
    markdown: "# Plan",
    streaming: true,
  };

  const baseProjection: OrchestrationV2ThreadProjection = {
    ...emptyProjection,
    runs: [{ ...run, status: "running", completedAt: null }],
    messages: [streamingMessage],
    plans: [streamingPlan],
    turnItems: [streamingReply, streamingReasoning, streamingPlanItem],
    visibleTurnItems: [streamingReply, streamingReasoning, streamingPlanItem].map(
      (item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      }),
    ),
  };

  it("applies fused message+reply deltas, preserves O(1) array replacement hints, and completes on done", () => {
    const mid = applyOrchestrationV2ThreadTextDelta(baseProjection, {
      kind: "text-delta",
      sequence: 10,
      target: "message",
      id: messageId,
      mirrorItemId: replyId,
      offset: 3,
      chunk: "lo",
      occurredAt: later,
      updatedAt: now,
      mirrorUpdatedAt: later,
    });
    expect(mid).not.toBeNull();
    expect(mid?.updatedAt).toEqual(later);
    expect(mid?.messages[0]).toMatchObject({ text: "Hello", streaming: true, updatedAt: now });
    expect(mid?.turnItems[0]).toMatchObject({
      text: "Hello",
      streaming: true,
      status: "running",
      completedAt: null,
      updatedAt: later,
    });
    expect(mid?.visibleTurnItems[0]?.item).toBe(mid?.turnItems[0]);
    expect(getProjectionArrayReplacementIndex(baseProjection.messages, mid!.messages)).toBe(0);
    expect(getProjectionArrayReplacementIndex(baseProjection.turnItems, mid!.turnItems)).toBe(0);
    expect(
      getProjectionArrayReplacementIndex(baseProjection.visibleTurnItems, mid!.visibleTurnItems),
    ).toBe(0);

    const finished = applyOrchestrationV2ThreadTextDelta(mid, {
      kind: "text-delta",
      sequence: 11,
      target: "message",
      id: messageId,
      mirrorItemId: replyId,
      offset: 5,
      chunk: "!",
      occurredAt: laterStill,
      done: true,
    });
    expect(finished?.messages[0]).toMatchObject({
      text: "Hello!",
      streaming: false,
      updatedAt: laterStill,
    });
    expect(finished?.turnItems[0]).toMatchObject({
      text: "Hello!",
      streaming: false,
      status: "completed",
      completedAt: laterStill,
      updatedAt: laterStill,
    });
  });

  it("applies reasoning turn-item deltas while retaining deferredWork, and fused plan deltas", () => {
    const afterReasoning = applyOrchestrationV2ThreadTextDelta(baseProjection, {
      kind: "text-delta",
      sequence: 12,
      target: "turn-item",
      id: reasoningId,
      offset: 5,
      chunk: "ing...",
      occurredAt: later,
      done: true,
    });
    expect(afterReasoning?.turnItems[1]).toMatchObject({
      text: "Thinking...",
      streaming: false,
      status: "completed",
      completedAt: later,
      deferredWork: streamingReasoning.deferredWork,
    });

    const afterPlan = applyOrchestrationV2ThreadTextDelta(afterReasoning, {
      kind: "text-delta",
      sequence: 13,
      target: "plan",
      id: planId,
      mirrorItemId: planItemId,
      offset: 6,
      chunk: "\n1. Ship",
      occurredAt: laterStill,
    });
    expect(afterPlan?.plans[0]).toMatchObject({ markdown: "# Plan\n1. Ship" });
    expect(afterPlan?.turnItems[2]).toMatchObject({
      markdown: "# Plan\n1. Ship",
      updatedAt: laterStill,
    });
  });

  it("returns null without mutating when base record, offset, type, or link mismatches", () => {
    expect(
      applyOrchestrationV2ThreadTextDelta(null, {
        kind: "text-delta",
        sequence: 1,
        target: "message",
        id: messageId,
        offset: 0,
        chunk: "x",
        occurredAt: later,
      }),
    ).toBeNull();
    // Wrong offset
    expect(
      applyOrchestrationV2ThreadTextDelta(baseProjection, {
        kind: "text-delta",
        sequence: 2,
        target: "message",
        id: messageId,
        offset: 99,
        chunk: "!",
        occurredAt: later,
      }),
    ).toBeNull();
    // Unknown entity id
    expect(
      applyOrchestrationV2ThreadTextDelta(baseProjection, {
        kind: "text-delta",
        sequence: 3,
        target: "turn-item",
        id: TurnItemId.make("missing"),
        offset: 0,
        chunk: "!",
        occurredAt: later,
      }),
    ).toBeNull();
    // Mirrored item points to wrong item type (reasoning instead of assistant_message) with matching offset
    const threeCharReasoning: OrchestrationV2TurnItem = { ...streamingReasoning, text: "Thi" };
    const wrongMirrorProjection: OrchestrationV2ThreadProjection = {
      ...baseProjection,
      turnItems: [streamingReply, threeCharReasoning, streamingPlanItem],
      visibleTurnItems: baseProjection.visibleTurnItems.map((row) =>
        row.sourceItemId === reasoningId ? { ...row, item: threeCharReasoning } : row,
      ),
    };
    expect(
      applyOrchestrationV2ThreadTextDelta(wrongMirrorProjection, {
        kind: "text-delta",
        sequence: 4,
        target: "message",
        id: messageId,
        mirrorItemId: reasoningId,
        offset: 3,
        chunk: "!",
        occurredAt: later,
      }),
    ).toBeNull();
    // Non-streaming message refuses delta
    const finishedProjection: OrchestrationV2ThreadProjection = {
      ...baseProjection,
      messages: [{ ...streamingMessage, streaming: false }],
    };
    expect(
      applyOrchestrationV2ThreadTextDelta(finishedProjection, {
        kind: "text-delta",
        sequence: 5,
        target: "message",
        id: messageId,
        offset: 3,
        chunk: "!",
        occurredAt: later,
      }),
    ).toBeNull();
    expect(baseProjection.messages[0]?.text).toBe("Hel");
  });

  it("preserves pending background task nativeItemRef and retained messages across live updates", () => {
    const bgRunId = RunId.make("run-bg-live");
    const activeRunId = RunId.make("run-active-live");
    const bgMsgId = MessageId.make("msg-bg-live");
    const streamMsgId = MessageId.make("msg-stream-live");
    const bgCmdItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-bg-cmd-live"),
      threadId,
      runId: bgRunId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: {
        driver: ProviderDriverKind.make("claudeAgent"),
        nativeId: "bg_task_1",
        strength: "strong",
      },
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "tail -f server.log",
      type: "command_execution",
      input: "tail -f server.log",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    const streamingMsg: OrchestrationV2ConversationMessage = {
      id: streamMsgId,
      threadId,
      runId: activeRunId,
      nodeId: null,
      role: "assistant",
      text: "Working",
      attachments: [],
      streaming: true,
      createdBy: "agent",
      creationSource: "provider",
      createdAt: now,
      updatedAt: now,
    };
    const streamingItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-stream-live"),
      threadId,
      runId: activeRunId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "running",
      title: null,
      type: "assistant_message",
      messageId: streamMsgId,
      text: "Working",
      streaming: true,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    const projection: OrchestrationV2ThreadProjection = {
      ...baseProjection,
      providerThreads: [
        {
          id: ProviderThreadId.make("pt-bg-live"),
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: baseProjection.thread.providerInstanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 2,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [{ kind: "command", taskId: "bg_task_1", runId: bgRunId }],
          contextUsage: null,
          nativeMetadata: null,
          goal: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
      messages: [
        {
          id: bgMsgId,
          threadId,
          runId: bgRunId,
          nodeId: null,
          role: "assistant",
          text: "Background task started",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
          updatedAt: now,
        },
        streamingMsg,
      ],
      turnItems: [bgCmdItem, streamingItem],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: bgCmdItem.id,
          item: bgCmdItem,
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: streamingItem.id,
          item: streamingItem,
        },
      ],
    };

    const settledBgEvent: OrchestrationV2DomainEvent = {
      id: EventId.make("ev-bg-settled"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: { ...bgCmdItem, status: "completed", exitCode: 0, completedAt: now },
    };
    const afterBgUpdate = applyOrchestrationV2ProjectionEvent(projection, settledBgEvent, {
      partialTimeline: true,
      latestLocalTurnOrdinal: 2,
    })!;
    expect(
      afterBgUpdate.turnItems.find((item) => item.id === bgCmdItem.id)?.nativeItemRef?.nativeId,
    ).toBe("bg_task_1");
    expect(afterBgUpdate.messages.map((message) => message.id)).toEqual([bgMsgId, streamMsgId]);

    const afterDelta = applyOrchestrationV2ThreadTextDelta(
      afterBgUpdate,
      {
        kind: "text-delta",
        sequence: 10,
        target: "message",
        id: streamMsgId,
        mirrorItemId: streamingItem.id,
        offset: 7,
        chunk: " on it",
        occurredAt: now,
        done: true,
      },
      { partialTimeline: true, latestLocalTurnOrdinal: 2 },
    )!;
    expect(afterDelta.messages.map((message) => [message.id, message.text])).toEqual([
      [bgMsgId, "Background task started"],
      [streamMsgId, "Working on it"],
    ]);
    expect(
      afterDelta.turnItems.find((item) => item.id === bgCmdItem.id)?.nativeItemRef?.nativeId,
    ).toBe("bg_task_1");
  });
});

describe("compacted reasoning live settle", () => {
  const streamedText = `**Old heading**\n\n${"Full live reasoning trace streamed to an open row. ".repeat(10)}`;

  // Previews mirror the server compactor: heading line, then collapsed body cut with `…`.
  it.each([
    [
      "keeps streamed text when the preview agrees",
      "**Old heading**\nFull live reasoning trace…",
      streamedText,
    ],
    [
      "shows the preview when settled text was corrected",
      "**Correct heading**\nFull live reasoning trace…",
      "**Correct heading**\nFull live reasoning trace…",
    ],
  ])("%s", (_name, preview, expectedText) => {
    const reasoningId = TurnItemId.make("reasoning-live-settle");
    const streamingReasoning: OrchestrationV2TurnItem = {
      id: reasoningId,
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 10,
      status: "running",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "reasoning",
      text: streamedText,
      streaming: true,
    };
    const settledCompacted: OrchestrationV2TurnItem = {
      ...streamingReasoning,
      status: "completed",
      completedAt: now,
      text: preview,
      textOmitted: true,
      streaming: false,
    };

    const duringStream = applyOrchestrationV2ProjectionEvent(emptyProjection, {
      id: "event-reasoning-stream",
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: streamingReasoning,
    } as OrchestrationV2DomainEvent);
    const afterSettle = applyOrchestrationV2ProjectionEvent(duringStream, {
      id: "event-reasoning-settled",
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: settledCompacted,
    } as OrchestrationV2DomainEvent);

    const settledItem = afterSettle?.turnItems.find((item) => item.id === reasoningId);
    expect(settledItem).toMatchObject({
      type: "reasoning",
      status: "completed",
      text: expectedText,
      textOmitted: true,
      streaming: false,
    });
  });
});
