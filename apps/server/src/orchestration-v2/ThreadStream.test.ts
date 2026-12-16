import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  ContextHandoffId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2ThreadStreamItem,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  PLUGIN_CONTEXT_TOOL_NAME,
  PLUGIN_ENRICH_LIMITS,
  PluginEnrichResult,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";

import {
  applyOrchestrationV2ProjectionEvent,
  applyOrchestrationV2ThreadTextDelta,
} from "../../../../packages/client-runtime/src/state/orchestrationV2Projection.ts";
import {
  buildBoundedThreadStreamSnapshot,
  decideThreadResume,
  THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
  THREAD_RESUME_MAX_REPLAY_EVENTS,
  withLiveTextDeltas,
} from "./ThreadStream.ts";
import { makeLiveBodyDeduper } from "./WireProjection.ts";
import { notificationTurnItem } from "@t3tools/provider-core/server/notification";
import { enrichesRunTurn } from "./RunContextEnrichment.ts";
import {
  isThreadHistoryUserTurn,
  OLDER_THREAD_USER_TURN_LIMIT,
  selectHistoryPageFromCursor,
  THREAD_HISTORY_PAGE_POLICY,
} from "./threadHistoryPaging.ts";

const decodeEnrichResult = Schema.decodeUnknownSync(PluginEnrichResult);
const NOW = DateTime.makeUnsafe("2026-09-08T00:00:00.000Z");
const THREAD_ID = ThreadId.make("thread-stream-test");

function timelineProjection(itemCount: number): OrchestrationV2ThreadProjection {
  return projectionOf(
    Array.from({ length: itemCount }, (_, index) => {
      const id = TurnItemId.make(`item-${index}`);
      return {
        id,
        type: "command_execution",
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: index + 1,
        status: "completed",
        title: `Command ${index}`,
        input: `command-${index}`,
        output: `output-${index}`,
        exitCode: 0,
        startedAt: NOW,
        completedAt: NOW,
        updatedAt: NOW,
      } satisfies OrchestrationV2TurnItem;
    }),
  );
}

function projectionOf(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): OrchestrationV2ThreadProjection {
  const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = items.map((item, index) => ({
    position: index,
    visibility: "local",
    sourceThreadId: THREAD_ID,
    sourceItemId: item.id,
    item,
  }));
  return {
    thread: {
      id: THREAD_ID,
      projectId: "project-stream-test",
      title: "Thread stream test",
      providerInstanceId: "codex",
      modelSelection: null,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: THREAD_ID,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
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
    turnItems: visibleTurnItems.map((row) => row.item),
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: NOW,
  } as unknown as OrchestrationV2ThreadProjection;
}

describe("decideThreadResume", () => {
  it("replays when the event count is within the bound", () => {
    expect(
      decideThreadResume({
        afterSequence: 10,
        highWater: 20_000,
        replayEventCount: THREAD_RESUME_MAX_REPLAY_EVENTS,
        replayEncodedBytes: THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
      }),
    ).toEqual({
      mode: "replay",
      afterSequence: 10,
      throughSequence: 20_000,
    });
  });

  it("falls back to a snapshot when encoded replay bytes exceed the bound", () => {
    expect(
      decideThreadResume({
        afterSequence: 10,
        highWater: 11,
        replayEventCount: 1,
        replayEncodedBytes: THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES + 1,
      }),
    ).toEqual({ mode: "snapshot" });
  });

  it("builds socket fallback snapshots with a bounded timeline and history cursor", () => {
    const projection = timelineProjection(80);
    // A delivered side chat digest stays "ready", which bounded snapshots keep.
    const sideChatHandoff = {
      id: ContextHandoffId.make("side-chat-handoff"),
      transferId: ContextTransferId.make("side-chat-transfer"),
      threadId: THREAD_ID,
      targetRunId: RunId.make("side-chat-run"),
      fromProviderThreadIds: [],
      toProviderThreadId: ProviderThreadId.make("side-chat-provider-thread"),
      coveredRunOrdinals: { from: 1, to: 1 },
      strategy: "manual_context",
      status: "ready",
      summaryMessageId: null,
      summaryText: "x".repeat(8_000),
      delivery: { nativeThreadId: "native", status: "inline", itemIds: [] },
      createdByProviderInstanceId: null,
      createdAt: NOW,
      updatedAt: NOW,
    } satisfies OrchestrationV2ContextHandoff;
    const snapshot = buildBoundedThreadStreamSnapshot({
      snapshotSequence: 44,
      projection: { ...projection, contextHandoffs: [sideChatHandoff] },
    });

    expect(snapshot.projection.contextHandoffs.map((handoff) => handoff.summaryText)).toEqual([""]);
    expect(snapshot.kind).toBe("snapshot");
    expect(snapshot.snapshotSequence).toBe(44);
    expect(snapshot.projection.visibleTurnItems).toHaveLength(75);
    expect(snapshot.projection.turnItems).toHaveLength(75);
    expect(snapshot.historyCursor).not.toBeNull();
    expect(snapshot.hasMoreHistory).toBe(true);
    expect(snapshot.latestLocalTurnOrdinal).toBe(80);
  });
});

describe("compact bounded snapshots", () => {
  const FORK_PARENT = ThreadId.make("thread-stream-parent");
  const decodeStreamItem = Schema.decodeUnknownSync(
    Schema.toCodecJson(OrchestrationV2ThreadStreamItem),
  );
  const encodeStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));

  function forkProjection(): OrchestrationV2ThreadProjection {
    const base = timelineProjection(6);
    const local = base.visibleTurnItems.slice(3).map((row, index) => ({ ...row, position: index }));
    const inherited = base.visibleTurnItems.slice(0, 3).map((row, index) => {
      const item = { ...row.item, id: TurnItemId.make(`parent-${index}`), threadId: FORK_PARENT };
      return {
        position: index,
        visibility: "inherited" as const,
        sourceThreadId: FORK_PARENT,
        sourceItemId: item.id,
        item,
      };
    });
    const request = {
      ...base.turnItems[0]!,
      id: TurnItemId.make("interrupt-request"),
      type: "run_interrupt_request",
      ordinal: 0,
      message: "Stop",
    } as unknown as OrchestrationV2TurnItem;
    return {
      ...base,
      turnItems: [request, ...local.map((row) => row.item)],
      visibleTurnItems: [...inherited, ...local].map((row, position) => ({ ...row, position })),
    };
  }

  it.each([
    ["linear", () => timelineProjection(80)],
    ["fork with retained interrupt request", forkProjection],
  ])("restores the exact opted-out snapshot for %s threads", (_, makeProjection) => {
    const base = makeProjection();
    const projection = {
      ...base,
      thread: { ...base.thread, modelSelection: { instanceId: "codex", model: "gpt-5" } },
    } as OrchestrationV2ThreadProjection;
    const full = buildBoundedThreadStreamSnapshot({ snapshotSequence: 44, projection });
    const compact = buildBoundedThreadStreamSnapshot({
      snapshotSequence: 44,
      projection,
      compactTurnItems: true,
    });

    expect("turnItemsOmitLocalVisible" in full).toBe(false);
    expect(compact.turnItemsOmitLocalVisible).toBe(true);
    expect(compact.projection.turnItems.length).toBeLessThan(full.projection.turnItems.length);
    const { turnItemsOmitLocalVisible: _marker, ...compactFields } = compact;
    expect({ ...compactFields, projection: full.projection }).toEqual(full);

    const decodedFull = decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(full))));
    const decodedCompact = decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(compact))));
    if (decodedFull.kind !== "snapshot" || decodedCompact.kind !== "snapshot") {
      throw new Error("Expected snapshots");
    }
    expect(boundedSnapshotProjection(decodedCompact)).toEqual(decodedFull.projection);
  });

  it("compacts reasoning, subagent, and checkpoint turn items without breaking turnItems compaction or checkpoints", () => {
    const base = timelineProjection(4);
    const checkpointId = CheckpointId.make("checkpoint-stream");
    const scopeId = CheckpointScopeId.make("scope-stream");
    const subagentId = NodeId.make("node:stream-subagent");
    const checkpointFiles = [
      { path: "src/index.ts", kind: "modified", additions: 8, deletions: 2 },
      { path: "src/util.ts", kind: "added", additions: 15, deletions: 0 },
    ];
    const itemBase = {
      threadId: THREAD_ID,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      status: "completed" as const,
      title: null,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    };
    const reasoningItem: OrchestrationV2TurnItem = {
      ...itemBase,
      id: TurnItemId.make("reasoning-stream"),
      ordinal: 5,
      type: "reasoning",
      text: "Long settled reasoning trace for bounded snapshot. ".repeat(15),
      streaming: false,
    };
    const subagentItem: OrchestrationV2TurnItem = {
      ...itemBase,
      id: TurnItemId.make("subagent-stream"),
      ordinal: 6,
      type: "subagent",
      subagentId,
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      title: "Inspect stream",
      prompt: "Long subagent prompt. ".repeat(30),
      result: "Long subagent result. ".repeat(30),
    };
    const checkpointItem: OrchestrationV2TurnItem = {
      ...itemBase,
      id: TurnItemId.make("checkpoint-stream-item"),
      ordinal: 7,
      type: "checkpoint",
      checkpointId,
      scopeId,
      files: checkpointFiles,
    };
    const added = [reasoningItem, subagentItem, checkpointItem];
    const projection: OrchestrationV2ThreadProjection = {
      ...base,
      thread: {
        ...base.thread,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      },
      subagents: [
        {
          id: subagentId,
          threadId: THREAD_ID,
          runId: null,
          parentNodeId: NodeId.make("node:root"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: subagentItem.prompt,
          title: subagentItem.title,
          model: null,
          status: "completed",
          result: subagentItem.result,
          startedAt: NOW,
          completedAt: NOW,
          updatedAt: NOW,
        },
      ],
      checkpoints: [
        {
          id: checkpointId,
          threadId: THREAD_ID,
          scopeId,
          runId: null,
          nodeId: NodeId.make("node:root"),
          parentCheckpointId: null,
          ordinalWithinScope: 1,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/checkpoints/stream"),
          status: "ready",
          files: checkpointFiles,
          capturedAt: NOW,
        },
      ],
      turnItems: [...base.turnItems, ...added],
      visibleTurnItems: [
        ...base.visibleTurnItems,
        ...added.map((item, offset) => ({
          position: base.visibleTurnItems.length + offset,
          visibility: "local" as const,
          sourceThreadId: THREAD_ID,
          sourceItemId: item.id,
          item,
        })),
      ],
    };

    const compact = buildBoundedThreadStreamSnapshot({
      snapshotSequence: 55,
      projection,
      compactTurnItems: true,
      dedupeBodies: true,
      compactIds: true,
      compactItemBodies: true,
    });
    expect(compact.turnItemsOmitLocalVisible).toBe(true);
    expect(compact.projection.turnItems).toEqual([]);
    expect(compact.projection.checkpoints[0]?.files).toEqual(checkpointFiles);

    const decoded = decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(compact))));
    if (decoded.kind !== "snapshot") throw new Error("Expected snapshot");
    const restored = boundedSnapshotProjection(decoded);
    const restoredReasoning = restored.visibleTurnItems.find(
      (row) => row.item.id === reasoningItem.id,
    )?.item;
    const restoredSubagent = restored.visibleTurnItems.find(
      (row) => row.item.id === subagentItem.id,
    )?.item;
    const restoredCheckpoint = restored.visibleTurnItems.find(
      (row) => row.item.id === checkpointItem.id,
    )?.item;

    expect(restoredReasoning).toMatchObject({ type: "reasoning", textOmitted: true });
    if (restoredReasoning?.type === "reasoning") {
      expect(restoredReasoning.text.length).toBeLessThanOrEqual(200);
    }
    expect(restoredSubagent).toMatchObject({
      type: "subagent",
      prompt: "",
      promptOmitted: true,
      resultOmitted: true,
    });
    if (restoredSubagent?.type === "subagent") {
      expect(restoredSubagent.result?.length).toBeGreaterThan(0);
      expect(restoredSubagent.result?.length).toBeLessThanOrEqual(320);
    }
    // Checkpoints present in `projection.checkpoints` restore complete files and strip `filesTotal`/`filesOmitted`.
    expect(restoredCheckpoint).toMatchObject({
      type: "checkpoint",
      files: checkpointFiles,
    });
    expect("filesTotal" in (restoredCheckpoint ?? {})).toBe(false);
    expect("filesOmitted" in (restoredCheckpoint ?? {})).toBe(false);
  });
});

describe("withLiveTextDeltas", () => {
  const codec = Schema.toCodecJson(OrchestrationV2ThreadStreamItem);
  const encodeStreamItem = Schema.encodeSync(codec);
  const decodeStreamItem = Schema.decodeUnknownSync(codec);
  const RUN_ID = RunId.make("run-delta-test");
  const NODE_ID = NodeId.make("node-delta-test");
  const MESSAGE_ID = MessageId.make("msg-delta-test");
  const REPLY_ITEM_ID = TurnItemId.make("item-reply-delta-test");
  const REASONING_ITEM_ID = TurnItemId.make("item-reasoning-delta-test");
  const TOOL_ITEM_ID = TurnItemId.make("item-tool-delta-test");
  const PLAN_ID = PlanId.make("plan-delta-test");
  const PLAN_ITEM_ID = TurnItemId.make("item-plan-delta-test");

  const atMs = (offsetMs: number) => DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + offsetMs);

  const messagePayload = (
    text: string,
    options: {
      readonly id?: MessageId;
      readonly streaming?: boolean;
      readonly updatedAt?: DateTime.Utc;
      readonly attachments?: OrchestrationV2ConversationMessage["attachments"];
    } = {},
  ): OrchestrationV2ConversationMessage => ({
    id: options.id ?? MESSAGE_ID,
    threadId: THREAD_ID,
    runId: RUN_ID,
    nodeId: NODE_ID,
    role: "assistant",
    text,
    attachments: options.attachments ?? [],
    streaming: options.streaming ?? true,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: NOW,
    updatedAt: options.updatedAt ?? NOW,
  });

  const replyItemPayload = (
    text: string,
    options: {
      readonly id?: TurnItemId;
      readonly messageId?: MessageId;
      readonly streaming?: boolean;
      readonly status?: OrchestrationV2TurnItem["status"];
      readonly updatedAt?: DateTime.Utc;
      readonly completedAt?: DateTime.Utc | null;
      readonly phase?: "commentary" | "partial_answer" | "final_answer";
      readonly ordinal?: number;
    } = {},
  ): OrchestrationV2TurnItem => ({
    id: options.id ?? REPLY_ITEM_ID,
    type: "assistant_message",
    threadId: THREAD_ID,
    runId: RUN_ID,
    nodeId: NODE_ID,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: options.ordinal ?? 3,
    status: options.status ?? "running",
    title: null,
    startedAt: NOW,
    completedAt: options.completedAt ?? null,
    updatedAt: options.updatedAt ?? NOW,
    messageId: options.messageId ?? MESSAGE_ID,
    text,
    streaming: options.streaming ?? true,
    ...(options.phase === undefined ? {} : { phase: options.phase }),
  });

  const reasoningItemPayload = (
    text: string,
    options: {
      readonly id?: TurnItemId;
      readonly streaming?: boolean;
      readonly status?: OrchestrationV2TurnItem["status"];
      readonly updatedAt?: DateTime.Utc;
      readonly completedAt?: DateTime.Utc | null;
      readonly ordinal?: number;
    } = {},
  ): OrchestrationV2TurnItem => ({
    id: options.id ?? REASONING_ITEM_ID,
    type: "reasoning",
    threadId: THREAD_ID,
    runId: RUN_ID,
    nodeId: NODE_ID,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: options.ordinal ?? 1,
    status: options.status ?? "running",
    title: null,
    startedAt: NOW,
    completedAt: options.completedAt ?? null,
    updatedAt: options.updatedAt ?? NOW,
    text,
    streaming: options.streaming ?? true,
  });

  const planPayload = (
    markdown: string,
    status: OrchestrationV2PlanArtifact["status"] = "draft",
  ): OrchestrationV2PlanArtifact => ({
    id: PLAN_ID,
    threadId: THREAD_ID,
    runId: RUN_ID,
    nodeId: NODE_ID,
    status,
    kind: "proposed_plan",
    markdown,
  });

  const planItemPayload = (
    markdown: string,
    options: {
      readonly streaming?: boolean;
      readonly status?: OrchestrationV2TurnItem["status"];
      readonly updatedAt?: DateTime.Utc;
      readonly completedAt?: DateTime.Utc | null;
    } = {},
  ): OrchestrationV2TurnItem => ({
    id: PLAN_ITEM_ID,
    type: "proposed_plan",
    threadId: THREAD_ID,
    runId: RUN_ID,
    nodeId: NODE_ID,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 4,
    status: options.status ?? "running",
    title: null,
    startedAt: NOW,
    completedAt: options.completedAt ?? null,
    updatedAt: options.updatedAt ?? NOW,
    planId: PLAN_ID,
    markdown,
    streaming: options.streaming ?? true,
  });

  const eventItem = (
    sequence: number,
    event: Omit<OrchestrationV2DomainEvent, "id" | "threadId" | "occurredAt"> & {
      readonly occurredAt?: DateTime.Utc;
    },
  ): Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }> => ({
    kind: "event",
    sequence,
    event: {
      id: EventId.make(`event-${sequence}`),
      threadId: THREAD_ID,
      occurredAt: event.occurredAt ?? NOW,
      ...event,
    } as OrchestrationV2DomainEvent,
  });

  const chunkedStream = (
    batches: ReadonlyArray<ReadonlyArray<OrchestrationV2ThreadStreamItem>>,
  ): Stream.Stream<OrchestrationV2ThreadStreamItem> =>
    batches.reduce<Stream.Stream<OrchestrationV2ThreadStreamItem>>(
      (acc, batch) => Stream.concat(acc, Stream.fromIterable(batch)),
      Stream.empty,
    );

  const wireRoundTrip = (items: ReadonlyArray<OrchestrationV2ThreadStreamItem>) => {
    let bytes = 0;
    const decoded: Array<OrchestrationV2ThreadStreamItem> = [];
    for (const item of items) {
      const json = JSON.stringify(encodeStreamItem(item));
      bytes += Buffer.byteLength(json, "utf8");
      decoded.push(decodeStreamItem(JSON.parse(json)));
    }
    return { decoded, bytes };
  };

  const applyWireStream = (
    initial: OrchestrationV2ThreadProjection,
    items: ReadonlyArray<OrchestrationV2ThreadStreamItem>,
  ): OrchestrationV2ThreadProjection => {
    let projection = initial;
    for (const item of items) {
      if (item.kind === "snapshot") {
        projection = boundedSnapshotProjection(item);
        continue;
      }
      if (item.kind === "event") {
        const next = applyOrchestrationV2ProjectionEvent(projection, item.event);
        if (next === null) throw new Error("Unexpected null event projection");
        projection = next;
        continue;
      }
      if (item.kind === "text-delta") {
        const next = applyOrchestrationV2ThreadTextDelta(projection, item);
        if (next === null) {
          throw new Error(`Unexpected text-delta mismatch at sequence ${item.sequence}`);
        }
        projection = next;
      }
    }
    return projection;
  };

  const emptyProjection = (): OrchestrationV2ThreadProjection => {
    const providerInstanceId = ProviderInstanceId.make("codex");
    return {
      thread: {
        id: THREAD_ID,
        projectId: ProjectId.make("project-stream-test"),
        title: "Thread stream test",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: THREAD_ID,
        },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: NOW,
        updatedAt: NOW,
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
      updatedAt: NOW,
    };
  };

  it.effect(
    "cuts streaming turn bytes by >=80% while matching full-event client state exactly",
    () =>
      Effect.gen(function* () {
        const initial = emptyProjection();
        const batches: Array<ReadonlyArray<OrchestrationV2ThreadStreamItem>> = [];
        let sequence = 1;

        // 15 chunks of streaming reasoning (~1.4 KB).
        let reasoningText = "";
        for (let index = 0; index < 15; index += 1) {
          const chunk = `Reasoning step ${index}: inspecting module boundaries and streaming delta invariants.\n`;
          reasoningText += chunk;
          const done = index === 14;
          const at = atMs(index * 50);
          batches.push([
            eventItem(sequence++, {
              type: "turn-item.updated",
              occurredAt: at,
              payload: reasoningItemPayload(reasoningText, {
                streaming: !done,
                status: done ? "completed" : "running",
                completedAt: done ? at : null,
                updatedAt: at,
              }),
            }),
          ]);
        }

        // Interleaved tool call between reasoning and assistant reply.
        const toolAt = atMs(800);
        batches.push([
          eventItem(sequence++, {
            type: "turn-item.updated",
            occurredAt: toolAt,
            payload: {
              id: TOOL_ITEM_ID,
              type: "command_execution",
              threadId: THREAD_ID,
              runId: RUN_ID,
              nodeId: NODE_ID,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: "Check tests",
              input: "vp test run",
              exitCode: 0,
              startedAt: toolAt,
              completedAt: toolAt,
              updatedAt: toolAt,
            },
          }),
        ]);

        // 50 chunks of paired assistant message + turn-item (>10 KB).
        let replyText = "";
        for (let index = 0; index < 50; index += 1) {
          const chunk =
            `Paragraph ${index}: streaming incremental text deltas eliminates quadratic prefix ` +
            `retransmissions across every coalesced frame and fuses mirrored assistant records ` +
            `into one compact wire update without touching persistence.\n`;
          replyText += chunk;
          const done = index === 49;
          const at = atMs(1_000 + index * 50);
          batches.push([
            eventItem(sequence++, {
              type: "message.updated",
              occurredAt: at,
              payload: messagePayload(replyText, { streaming: !done, updatedAt: at }),
            }),
            eventItem(sequence++, {
              type: "turn-item.updated",
              occurredAt: at,
              payload: replyItemPayload(replyText, {
                streaming: !done,
                status: done ? "completed" : "running",
                completedAt: done ? at : null,
                updatedAt: at,
              }),
            }),
          ]);
        }

        // 10 chunks of paired proposed_plan updates, ending with status transition.
        let planText = "";
        for (let index = 0; index < 10; index += 1) {
          planText += `- Step ${index}: verify contract codec, server encoder, and client reducer alignment.\n`;
          const done = index === 9;
          const at = atMs(4_000 + index * 50);
          batches.push([
            eventItem(sequence++, {
              type: "plan.updated",
              occurredAt: at,
              payload: planPayload(planText, done ? "active" : "draft"),
            }),
            eventItem(sequence++, {
              type: "turn-item.updated",
              occurredAt: at,
              payload: planItemPayload(planText, {
                streaming: !done,
                status: done ? "completed" : "running",
                completedAt: done ? at : null,
                updatedAt: at,
              }),
            }),
          ]);
        }

        expect(Buffer.byteLength(replyText, "utf8")).toBeGreaterThan(10_000);
        expect(Buffer.byteLength(replyText + reasoningText + planText, "utf8")).toBeGreaterThan(
          12_000,
        );

        const legacyStream = chunkedStream(batches).pipe(Stream.map(makeLiveBodyDeduper()));
        const deltaStream = chunkedStream(batches).pipe(
          withLiveTextDeltas,
          Stream.map(makeLiveBodyDeduper()),
        );

        const [legacyItems, deltaItems] = yield* Effect.all([
          Stream.runCollect(legacyStream),
          Stream.runCollect(deltaStream),
        ]);

        const legacyWire = wireRoundTrip(legacyItems);
        const deltaWire = wireRoundTrip(deltaItems);

        const legacyProjection = applyWireStream(initial, legacyWire.decoded);
        const deltaProjection = applyWireStream(initial, deltaWire.decoded);

        expect(deltaProjection).toEqual(legacyProjection);
        expect(deltaWire.decoded.some((item) => item.kind === "text-delta")).toBe(true);
        expect(legacyWire.decoded.every((item) => item.kind === "event")).toBe(true);
        expect(deltaItems.length).toBeLessThan(legacyItems.length);

        const reduction = 1 - deltaWire.bytes / legacyWire.bytes;
        expect(reduction).toBeGreaterThanOrEqual(0.8);
      }),
  );

  it.effect(
    "falls back cleanly on non-prefix edits, metadata changes, and non-completed terminal statuses",
    () =>
      Effect.gen(function* () {
        const initial = emptyProjection();
        const t1 = atMs(50);
        const t2 = atMs(100);
        const t3 = atMs(150);
        const t4 = atMs(200);
        const t5 = atMs(250);
        const batches: Array<ReadonlyArray<OrchestrationV2ThreadStreamItem>> = [
          // Initial chunk.
          [
            eventItem(1, {
              type: "message.updated",
              occurredAt: NOW,
              payload: messagePayload("Hello"),
            }),
            eventItem(2, {
              type: "turn-item.updated",
              occurredAt: NOW,
              payload: replyItemPayload("Hello", { phase: "commentary" }),
            }),
          ],
          // Non-prefix rewrite (e.g. provider corrected earlier text).
          [
            eventItem(3, {
              type: "message.updated",
              occurredAt: t1,
              payload: messagePayload("Hi there", { updatedAt: t1 }),
            }),
            eventItem(4, {
              type: "turn-item.updated",
              occurredAt: t1,
              payload: replyItemPayload("Hi there", { phase: "commentary", updatedAt: t1 }),
            }),
          ],
          // Normal append resumes delta encoding after fallback, with distinct message/item timestamps.
          [
            eventItem(5, {
              type: "message.updated",
              occurredAt: t2,
              payload: messagePayload("Hi there!", { updatedAt: t1 }),
            }),
            eventItem(6, {
              type: "turn-item.updated",
              occurredAt: t3,
              payload: replyItemPayload("Hi there!", { phase: "commentary", updatedAt: t2 }),
            }),
          ],
          // Phase metadata change on turn-item forces turn-item fallback while message still deltas.
          [
            eventItem(7, {
              type: "message.updated",
              occurredAt: t4,
              payload: messagePayload("Hi there! More", { updatedAt: t4 }),
            }),
            eventItem(8, {
              type: "turn-item.updated",
              occurredAt: t4,
              payload: replyItemPayload("Hi there! More", { phase: "final_answer", updatedAt: t4 }),
            }),
          ],
          // Terminal interrupted status: message completes via done:true, turn-item falls back with deduped text.
          [
            eventItem(9, {
              type: "message.updated",
              occurredAt: t5,
              payload: messagePayload("Hi there! More", { streaming: false, updatedAt: t5 }),
            }),
            eventItem(10, {
              type: "turn-item.updated",
              occurredAt: t5,
              payload: replyItemPayload("Hi there! More", {
                phase: "final_answer",
                streaming: false,
                status: "interrupted",
                completedAt: t5,
                updatedAt: t5,
              }),
            }),
          ],
        ];

        const [legacyItems, deltaItems] = yield* Effect.all([
          Stream.runCollect(chunkedStream(batches).pipe(Stream.map(makeLiveBodyDeduper()))),
          Stream.runCollect(
            chunkedStream(batches).pipe(withLiveTextDeltas, Stream.map(makeLiveBodyDeduper())),
          ),
        ]);

        const legacyWire = wireRoundTrip(legacyItems);
        const deltaWire = wireRoundTrip(deltaItems);
        expect(applyWireStream(initial, deltaWire.decoded)).toEqual(
          applyWireStream(initial, legacyWire.decoded),
        );

        // Seq 3-4 fell back to full events; seq 5-6 fused into one text-delta; seq 9 used done:true;
        // seq 10 fell back to a deduped full turn-item event.
        expect(
          deltaItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
        ).toEqual([
          ["event", 1],
          ["event", 2],
          ["event", 3],
          ["event", 4],
          ["text-delta", 6],
          ["text-delta", 7],
          ["event", 8],
          ["text-delta", 9],
          ["event", 10],
        ]);
        const finalTurnItem = deltaItems.at(-1);
        expect(
          finalTurnItem?.kind === "event" &&
            finalTurnItem.event.type === "turn-item.updated" &&
            finalTurnItem.event.payload.type === "assistant_message"
            ? finalTurnItem.event.payload.textOmitted
            : undefined,
        ).toBe(true);
      }),
  );

  it.effect(
    "seeds from compacted snapshots and resets tracked state across replacement snapshots",
    () =>
      Effect.gen(function* () {
        const initialMessage = messagePayload("Start", { streaming: true });
        const initialReply = replyItemPayload("Start", { streaming: true, ordinal: 1 });
        const initialReasoning = reasoningItemPayload("Step 1", { streaming: true, ordinal: 2 });
        const baseProjection: OrchestrationV2ThreadProjection = {
          ...emptyProjection(),
          messages: [initialMessage],
          turnItems: [initialReply, initialReasoning],
          visibleTurnItems: [initialReply, initialReasoning].map((item, position) => ({
            position,
            visibility: "local" as const,
            sourceThreadId: THREAD_ID,
            sourceItemId: item.id,
            item,
          })),
        };
        const firstSnapshot = buildBoundedThreadStreamSnapshot({
          snapshotSequence: 10,
          projection: baseProjection,
          compactTurnItems: true,
          dedupeBodies: true,
          compactIds: true,
        });
        const resetSnapshot = buildBoundedThreadStreamSnapshot({
          snapshotSequence: 20,
          projection: emptyProjection(),
          compactTurnItems: true,
          dedupeBodies: true,
          compactIds: true,
        });
        const t1 = atMs(50);
        const t2 = atMs(100);
        const batches: Array<ReadonlyArray<OrchestrationV2ThreadStreamItem>> = [
          [firstSnapshot],
          [
            eventItem(11, {
              type: "message.updated",
              occurredAt: t1,
              payload: messagePayload("Start + more", { updatedAt: t1 }),
            }),
            eventItem(12, {
              type: "turn-item.updated",
              occurredAt: t1,
              payload: replyItemPayload("Start + more", { ordinal: 1, updatedAt: t1 }),
            }),
          ],
          [
            eventItem(13, {
              type: "turn-item.updated",
              occurredAt: t1,
              payload: reasoningItemPayload("Step 1 -> Step 2", { ordinal: 2, updatedAt: t1 }),
            }),
          ],
          [resetSnapshot],
          // After reset snapshot clears the tracker, same entity ids must ship full, never delta.
          [
            eventItem(21, {
              type: "message.updated",
              occurredAt: t2,
              payload: messagePayload("Start + more + after reset", { updatedAt: t2 }),
            }),
          ],
        ];

        const [legacyItems, deltaItems] = yield* Effect.all([
          Stream.runCollect(chunkedStream(batches).pipe(Stream.map(makeLiveBodyDeduper()))),
          Stream.runCollect(
            chunkedStream(batches).pipe(withLiveTextDeltas, Stream.map(makeLiveBodyDeduper())),
          ),
        ]);

        const legacyWire = wireRoundTrip(legacyItems);
        const deltaWire = wireRoundTrip(deltaItems);
        const legacyResetIndex = legacyWire.decoded.findIndex(
          (item) => item.kind === "snapshot" && item.snapshotSequence === 20,
        );
        const deltaResetIndex = deltaWire.decoded.findIndex(
          (item) => item.kind === "snapshot" && item.snapshotSequence === 20,
        );
        expect(legacyResetIndex).toBeGreaterThan(0);
        expect(deltaResetIndex).toBeGreaterThan(0);
        // Compare before the replacement snapshot so a wrong reply or reasoning suffix cannot be masked.
        expect(
          applyWireStream(emptyProjection(), deltaWire.decoded.slice(0, deltaResetIndex)),
        ).toEqual(
          applyWireStream(emptyProjection(), legacyWire.decoded.slice(0, legacyResetIndex)),
        );
        expect(applyWireStream(emptyProjection(), deltaWire.decoded)).toEqual(
          applyWireStream(emptyProjection(), legacyWire.decoded),
        );
        expect(deltaItems.map((item) => item.kind)).toEqual([
          "snapshot",
          "text-delta",
          "text-delta",
          "snapshot",
          "event",
        ]);
      }),
  );

  it.effect("evicts old streaming entries once bounded memory is exceeded", () =>
    Effect.gen(function* () {
      const batches: Array<ReadonlyArray<OrchestrationV2ThreadStreamItem>> = [];
      let sequence = 1;
      for (let index = 0; index < 36; index += 1) {
        batches.push([
          eventItem(sequence++, {
            type: "turn-item.updated",
            payload: reasoningItemPayload(`item-${index}`, {
              id: TurnItemId.make(`reasoning-${index}`),
              ordinal: index + 1,
            }),
          }),
        ]);
      }
      // Item 0 was evicted from the 32-entry LRU -> must fall back to full event.
      // Item 35 is still in the LRU -> emits text-delta.
      batches.push([
        eventItem(sequence++, {
          type: "turn-item.updated",
          payload: reasoningItemPayload("item-0 appended", {
            id: TurnItemId.make("reasoning-0"),
            ordinal: 1,
          }),
        }),
        eventItem(sequence++, {
          type: "turn-item.updated",
          payload: reasoningItemPayload("item-35 appended", {
            id: TurnItemId.make("reasoning-35"),
            ordinal: 36,
          }),
        }),
      ]);

      const items = yield* Stream.runCollect(chunkedStream(batches).pipe(withLiveTextDeltas));
      const tail = items.slice(-2);
      expect(tail.map((item) => item.kind)).toEqual(["event", "text-delta"]);
    }),
  );

  it.effect(
    "preserves same-chunk synchronized markers alongside snapshots and fused text deltas",
    () =>
      Effect.gen(function* () {
        const initialMessage = messagePayload("Start", { streaming: true });
        const initialReply = replyItemPayload("Start", { streaming: true, ordinal: 1 });
        const snapshot = buildBoundedThreadStreamSnapshot({
          snapshotSequence: 10,
          projection: {
            ...emptyProjection(),
            messages: [initialMessage],
            turnItems: [initialReply],
            visibleTurnItems: [
              {
                position: 0,
                visibility: "local" as const,
                sourceThreadId: THREAD_ID,
                sourceItemId: initialReply.id,
                item: initialReply,
              },
            ],
          },
          compactTurnItems: true,
          dedupeBodies: true,
          compactIds: true,
        });
        const t1 = atMs(50);
        const batches: Array<ReadonlyArray<OrchestrationV2ThreadStreamItem>> = [
          [snapshot, { kind: "synchronized" }],
          [
            eventItem(11, {
              type: "message.updated",
              occurredAt: t1,
              payload: messagePayload("Start + synced", { updatedAt: t1 }),
            }),
            eventItem(12, {
              type: "turn-item.updated",
              occurredAt: t1,
              payload: replyItemPayload("Start + synced", { ordinal: 1, updatedAt: t1 }),
            }),
            { kind: "synchronized" },
          ],
        ];

        const chunks = yield* Stream.runCollect(
          chunkedStream(batches).pipe(
            withLiveTextDeltas,
            Stream.map(makeLiveBodyDeduper()),
            Stream.chunks,
          ),
        );
        expect(chunks.map((chunk) => chunk.map((item) => item.kind))).toEqual([
          ["snapshot", "synchronized"],
          ["text-delta", "synchronized"],
        ]);
      }),
  );
});

describe("plugin context and the history budget", () => {
  type RunMessage = {
    readonly text: string;
    readonly createdBy: "user" | "agent";
    readonly creationSource: "web" | "server";
  };
  let ordinal = 0;
  const itemBase = (id: string, run: number) => ({
    id: TurnItemId.make(id),
    threadId: THREAD_ID,
    runId: RunId.make(`run-${run}`),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: ordinal++,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
  });
  const userMessage = (run: number, message: RunMessage) =>
    ({
      ...itemBase(`prompt-${run}`, run),
      type: "user_message",
      status: "completed",
      title: null,
      createdBy: message.createdBy,
      creationSource: message.creationSource,
      inputIntent: "turn_start",
      messageId: MessageId.make(`prompt-${run}`),
      text: message.text,
      attachments: [],
    }) satisfies OrchestrationV2TurnItem;
  const record = (run: number, index: number, output: unknown) =>
    ({
      ...itemBase(`run-${run}:plugin-context:installation-${index}`, run),
      type: "dynamic_tool",
      status: "completed",
      title: `Added context from Plugin ${index}`,
      toolName: PLUGIN_CONTEXT_TOOL_NAME,
      toolSource: {
        key: `plugin:acme.plugin-${index}`,
        name: `Plugin ${index}`,
        kind: "integration",
      },
      input: {
        plugin: {
          id: `acme.plugin-${index}`,
          name: `Plugin ${index}`,
          installationId: `installation-${index}`,
          generation: 1,
        },
      },
      output,
    }) satisfies OrchestrationV2TurnItem;

  /** The largest valid answer one run keeps, written with `char`. */
  const contextAtTheRunBound = (char: string) => {
    const context: Array<{ title: string; text: string }> = [];
    const bytes = () => Buffer.byteLength(JSON.stringify({ context }), "utf8");
    while (bytes() < PLUGIN_ENRICH_LIMITS.maxRunContextBytes - 64) {
      const item = { title: `Notes ${context.length + 1}`, text: "" };
      context.push(item);
      while (
        item.text.length + char.length <= PLUGIN_ENRICH_LIMITS.maxTextLength &&
        bytes() + Buffer.byteLength(char, "utf8") <= PLUGIN_ENRICH_LIMITS.maxRunContextBytes
      ) {
        item.text += char;
      }
    }
    return context;
  };

  /**
   * A run's rows: its message and, when plugins are asked, the most context a
   * run keeps (one answer at the run budget, three calls and the overflow
   * record with the longest reason).
   */
  const runRows = (
    run: number,
    origin: "user" | "notification",
    char: string,
    enriches: (item: OrchestrationV2TurnItem) => boolean = enrichesRunTurn,
  ): OrchestrationV2TurnItem[] => {
    const message: RunMessage =
      origin === "user"
        ? { text: `Prompt ${run}`, createdBy: "user", creationSource: "web" }
        : {
            text: `Task ${run} finished.`,
            createdBy: "agent",
            creationSource: "server",
          };
    const prompt = userMessage(run, message);
    const row =
      origin === "user"
        ? prompt
        : notificationTurnItem(
            prompt,
            {
              notification: {
                source: { kind: "background_task" },
                outcome: "completed",
                summary: `Task ${run} finished`,
              },
            },
            [],
          );
    if (!enriches(row)) return [row];
    const reason = { reason: char.repeat(300) };
    return [
      row,
      record(run, 0, { context: contextAtTheRunBound(char) }),
      ...[1, 2, 3, 4].map((index) => record(run, index, reason)),
    ];
  };
  const pluginRecords = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
    items.filter(
      (item) =>
        item.type === "dynamic_tool" &&
        item.toolName === PLUGIN_CONTEXT_TOOL_NAME &&
        item.output !== undefined,
    );

  it.each([
    ["ASCII", "x"],
    ["multibyte", "字"],
  ])("builds a valid %s answer at the run budget", (_, char) => {
    const context = contextAtTheRunBound(char);
    expect(decodeEnrichResult({ context })).toEqual({ context });
    const bytes = Buffer.byteLength(JSON.stringify({ context }), "utf8");
    expect(bytes).toBeLessThanOrEqual(PLUGIN_ENRICH_LIMITS.maxRunContextBytes);
    expect(bytes).toBeGreaterThan(PLUGIN_ENRICH_LIMITS.maxRunContextBytes - 4);
  });

  it.each([
    ["ASCII", "x"],
    ["multibyte", "字"],
  ])("keeps ten human turns of the most %s plugin context to a third of the budget", (_, char) => {
    const items = Array.from({ length: 10 }, (_, run) => runRows(run, "user", char)).flat();

    const snapshot = buildBoundedThreadStreamSnapshot({
      snapshotSequence: 1,
      projection: projectionOf(items),
    });

    // Every record travels whole, both copies, and the snapshot stays in budget.
    expect(snapshot.projection.visibleTurnItems).toHaveLength(items.length);
    expect(pluginRecords(snapshot.projection.turnItems)).toHaveLength(50);
    expect(snapshot.hasMoreHistory).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(snapshot.projection))).toBeLessThan(
      THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes / 3,
    );
  });

  it("adds no context to prompted wakes, so one human turn and sixty wakes stay in budget", () => {
    const history = (enriches?: (item: OrchestrationV2TurnItem) => boolean) =>
      projectionOf([
        ...runRows(0, "user", "字", enriches),
        ...Array.from({ length: 60 }, (_, wake) =>
          runRows(wake + 1, "notification", "字", enriches),
        ).flat(),
      ]);

    const snapshot = buildBoundedThreadStreamSnapshot({
      snapshotSequence: 1,
      projection: history(),
    });

    // Wakes do not count as human turns, so the page keeps all of them; only
    // the human turn carries plugin context.
    expect(snapshot.projection.visibleTurnItems).toHaveLength(61 + 5);
    expect(new Set(pluginRecords(snapshot.projection.turnItems).map((item) => item.runId))).toEqual(
      new Set([RunId.make("run-0")]),
    );
    expect(snapshot.hasMoreHistory).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(snapshot.projection))).toBeLessThan(
      THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes / 3,
    );
    // Enriching every wake is what would pass the budget.
    expect(Buffer.byteLength(JSON.stringify(history(() => true)))).toBeGreaterThan(
      THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
    );
  });

  it("keeps an older page of twenty human turns with their context in budget", () => {
    const items = Array.from({ length: 35 }, (_, turn) => [
      ...runRows(turn * 4, "user", "字"),
      ...[1, 2, 3].flatMap((wake) => runRows(turn * 4 + wake, "notification", "字")),
    ]).flat();
    const projection = projectionOf(items);
    const snapshot = buildBoundedThreadStreamSnapshot({ snapshotSequence: 1, projection });
    expect(snapshot.historyCursor).not.toBeNull();

    const page = selectHistoryPageFromCursor({
      items: projection.visibleTurnItems,
      cursor: snapshot.historyCursor!,
      snapshotSequence: 1,
    });

    const pageItems = page.items.map((row) => row.item);
    expect(pageItems.filter(isThreadHistoryUserTurn)).toHaveLength(OLDER_THREAD_USER_TURN_LIMIT);
    expect(pluginRecords(pageItems)).toHaveLength(OLDER_THREAD_USER_TURN_LIMIT * 5);
    expect(Buffer.byteLength(JSON.stringify(page.items))).toBeLessThan(
      THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes / 2,
    );
  });
});
