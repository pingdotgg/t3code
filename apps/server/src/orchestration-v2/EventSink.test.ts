import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Result from "effect/Result";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips a project command's pre-commit write when a thread command owns its id", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("shared-command");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId: ThreadId.make("thread"),
      commandType: "thread.archive",
      rejectedAt: now,
      error: "rejected",
    });
    const projectId = ProjectId.make("project");
    const planned = planProjectCommand({
      command: { type: "project.create", commandId, projectId, title: "P", workspaceRoot: "/p" },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("project-created"),
      now,
    });
    assert.isTrue(Result.isSuccess(planned));
    if (!Result.isSuccess(planned)) return;
    let wrote = false;
    yield* sink
      .commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: planned.success,
        beforeCommit: Effect.sync(() => {
          wrote = true;
        }),
      })
      .pipe(Effect.flip);
    assert.isFalse(wrote);
  }).pipe(Effect.provide(layer)),
);

it.effect("drops a turn-end cancellation of a question answered after the terminal read it", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("question-race");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const providerTurnId = ProviderTurnId.make("provider-turn:question-race");
    const providerThreadId = ProviderThreadId.make("provider-thread:question-race");
    const nodeId = NodeId.make("node:question-race");
    const request: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("request:question-race"),
      nodeId,
      providerTurnId,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("provider-session:question-race"),
      },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: request.id,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item:question-race"),
      threadId,
      runId: null,
      nodeId,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: "Which option?",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId: request.id,
      questions: [],
    };
    let eventSeq = 0;
    const events = (
      payloads: ReadonlyArray<
        | {
            readonly type: "runtime-request.updated";
            readonly payload: OrchestrationV2RuntimeRequest;
          }
        | { readonly type: "node.updated"; readonly payload: OrchestrationV2ExecutionNode }
        | { readonly type: "turn-item.updated"; readonly payload: OrchestrationV2TurnItem }
      >,
    ): Array<OrchestrationV2DomainEvent> =>
      payloads.map((entry) => ({
        ...entry,
        id: EventId.make(`question-race:${++eventSeq}`),
        threadId,
        occurredAt: now,
      }));
    const question = (status: {
      readonly request: OrchestrationV2RuntimeRequest["status"];
      readonly node: OrchestrationV2ExecutionNode["status"];
      readonly item: OrchestrationV2TurnItem["status"];
    }) =>
      events([
        {
          type: "runtime-request.updated",
          payload: {
            ...request,
            status: status.request,
            resolvedAt: status.request === "pending" ? null : now,
          },
        },
        {
          type: "node.updated",
          payload: {
            ...node,
            status: status.node,
            completedAt: status.node === "waiting" ? null : now,
          },
        },
        {
          type: "turn-item.updated",
          payload: {
            ...item,
            status: status.item,
            completedAt: status.item === "waiting" ? null : now,
          },
        },
      ]);
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Question race",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("question-race:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: thread,
        },
        ...question({ request: "pending", node: "waiting", item: "waiting" }),
      ],
    });
    // The turn's terminal read the question as pending, then the user's answer committed first.
    const staleCancellation = question({
      request: "cancelled",
      node: "cancelled",
      item: "cancelled",
    });
    yield* sink.write({
      events: question({ request: "resolved", node: "completed", item: "completed" }),
    });
    const stored = yield* sink.write({
      guardPendingUserInputCancellations: true,
      events: staleCancellation,
    });
    assert.deepEqual(stored, []);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(
      projection.runtimeRequests.find((entry) => entry.id === request.id)?.status,
      "resolved",
    );
    assert.equal(projection.nodes.find((entry) => entry.id === nodeId)?.status, "completed");
    assert.equal(projection.turnItems.find((entry) => entry.id === item.id)?.status, "completed");
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["claudeAgent", "codex"])(
  "persists and streams the last category split for %s",
  (provider) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const threadId = ThreadId.make("context");
      const providerInstanceId = ProviderInstanceId.make(provider);
      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project"),
        title: "Context breakdown",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastVisitedAt: null,
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make("context:thread"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: thread,
          },
        ],
      });
      const breakdown = [
        { kind: "system_prompt", tokens: 300 },
        { kind: "messages", tokens: 700 },
      ] as const;
      const turn = {
        id: ProviderTurnId.make("context:first"),
        providerThreadId: ProviderThreadId.make("context:provider-thread"),
        nodeId: NodeId.make("context:node"),
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        tokenUsage: { usedTokens: 1_000, breakdown, updatedAt: DateTime.formatIso(now) },
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make("context:event:1"),
            type: "provider-turn.updated",
            threadId,
            driver: ProviderDriverKind.make(provider),
            occurredAt: now,
            payload: turn,
          },
        ],
      });
      const stored = yield* sink.write({
        events: [
          {
            id: EventId.make("context:event:2"),
            type: "provider-turn.updated",
            threadId,
            driver: ProviderDriverKind.make(provider),
            occurredAt: now,
            payload: {
              ...turn,
              id: ProviderTurnId.make("context:second"),
              ordinal: 2,
              status: "running",
              completedAt: null,
              tokenUsage: { usedTokens: 1_200, updatedAt: DateTime.formatIso(now) },
            },
          },
        ],
      });
      const expected =
        provider === "claudeAgent"
          ? ([
              { kind: "system_prompt", tokens: 300 },
              { kind: "messages", tokens: 900 },
            ] as const)
          : undefined;
      const live = stored[0]!.event;
      assert.equal(live.type, "provider-turn.updated");
      if (live.type !== "provider-turn.updated") return;
      assert.deepEqual(live.payload.tokenUsage?.breakdown, expected);
      const reloaded = yield* projections.getThreadProjection(threadId);
      assert.deepEqual(reloaded.providerTurns[1]?.tokenUsage?.breakdown, expected);
      const replayed = yield* events.read({ threadId }).pipe(Stream.runCollect);
      assert.deepEqual(replayed.at(-1)?.event, live);
    }).pipe(Effect.provide(layer)),
);
