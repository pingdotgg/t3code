import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 has this; @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

type ProviderThreadRecord = OrchestrationV2ThreadProjection["providerThreads"][number];
type ProviderTurnRecord = OrchestrationV2ThreadProjection["providerTurns"][number];
type NodeRecord = OrchestrationV2ThreadProjection["nodes"][number];
type UserInputQuestion = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_input_request" }
>["questions"][number];
type AnyCommand = Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0];
type OptionalCommandId<T> = T extends { readonly commandId: CommandId }
  ? Omit<T, "commandId"> & { readonly commandId?: CommandId }
  : T;

let seq = 0;
const nextTag = (prefix: string) => `${prefix}:${++seq}`;
const cid = CommandId.make;
const eid = EventId.make;
const mid = MessageId.make;
const nid = NodeId.make;
const ptid = ProviderThreadId.make;
const pturnId = ProviderTurnId.make;
const rid = RunId.make;
const raid = RunAttemptId.make;
const rrid = RuntimeRequestId.make;
const tid = ThreadId.make;
const tiid = TurnItemId.make;

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const makeTestLayer = (
  options: {
    readonly name?: string;
    readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
    readonly wrapProjectionStore?: (
      store: ProjectionStore.ProjectionStoreV2Shape,
    ) => ProjectionStore.ProjectionStoreV2Shape;
  } = {},
) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: options.name ?? "control-reads" },
      ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? [adapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        ...(options.wrapProjectionStore
          ? { wrapProjectionStore: options.wrapProjectionStore }
          : {}),
      },
    ),
  );
const layerTest = makeTestLayer();
const layerReactorTest = DelegatedTaskQuestionReactor.layer.pipe(
  Layer.provideMerge(Layer.fresh(layerTest)),
);

const nativeRef = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });

const testEnv = Effect.fn("test.env")(function* () {
  return {
    orchestrator: yield* Orchestrator.OrchestratorV2,
    projections: yield* ProjectionStore.ProjectionStoreV2,
    outbox: yield* EffectOutbox.EffectOutboxV2,
    eventSink: yield* EventSink.EventSinkV2,
    sql: yield* SqlClient.SqlClient,
    now: yield* DateTime.now,
  };
});

const dispatch = Effect.fn("test.dispatch")(function* (command: OptionalCommandId<AnyCommand>) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.dispatch({
    ...command,
    commandId: command.commandId ?? cid(nextTag(command.type)),
  } as AnyCommand);
});

const getProj = Effect.fn("test.getProj")(function* (threadId: ThreadId) {
  return yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(threadId);
});

const getShell = Effect.fn("test.getShell")(function* (threadId: ThreadId) {
  return yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadShell(threadId);
});

const applyEv = Effect.fn("test.applyEv")(function* (
  ...events: ReadonlyArray<OrchestrationV2DomainEvent>
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  for (const event of events) yield* projections.apply(event);
});

const writeEv = Effect.fn("test.writeEv")(function* (
  ...events: ReadonlyArray<OrchestrationV2DomainEvent>
) {
  return yield* (yield* EventSink.EventSinkV2).write({ events });
});

const outboxRequests = Effect.fn("test.outboxRequests")(function* (commandId: CommandId) {
  return (yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(commandId)).map(
    (e) => e.request,
  );
});

const createThread = Effect.fn("test.createThread")(function* (
  name: string,
  options: {
    readonly threadId?: ThreadId;
    readonly commandId?: CommandId;
    readonly projectId?: ProjectId;
    readonly title?: string;
    readonly runtimeMode?: "full-access" | "approval-required";
    readonly interactionMode?: "default" | "plan";
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "mcp";
    readonly importedNativeThread?: { readonly ref: ReturnType<typeof nativeRef> };
  } = {},
) {
  const threadId = options.threadId ?? tid(`thread:${name}`);
  const result = yield* dispatch({
    type: "thread.create",
    commandId: options.commandId ?? cid(`create:${name}`),
    threadId,
    projectId: options.projectId ?? ProjectId.make(`project:${name}`),
    title: options.title ?? name,
    modelSelection,
    runtimeMode: options.runtimeMode ?? "full-access",
    interactionMode: options.interactionMode ?? "default",
    branch: null,
    worktreePath: null,
    createdBy: options.createdBy ?? "user",
    creationSource: options.creationSource ?? "web",
    ...(options.importedNativeThread ? { importedNativeThread: options.importedNativeThread } : {}),
  });
  return { threadId, result };
});

const dispatchMessage = Effect.fn("test.dispatchMessage")(function* (
  threadId: ThreadId,
  name: string,
  options: {
    readonly text?: string;
    readonly dispatchMode?: { readonly type: "defer_start" | "start_immediately" };
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "mcp";
    readonly sourcePlanRef?: { readonly threadId: ThreadId; readonly planId: PlanId };
  } = {},
) {
  return yield* dispatch({
    type: "message.dispatch",
    commandId: cid(`dispatch:${name}`),
    threadId,
    messageId: mid(`message:${name}`),
    text: options.text ?? `Message ${name}`,
    attachments: [],
    dispatchMode: options.dispatchMode ?? { type: "start_immediately" },
    createdBy: options.createdBy ?? "user",
    creationSource: options.creationSource ?? "web",
    ...(options.sourcePlanRef ? { sourcePlanRef: options.sourcePlanRef } : {}),
  });
});

const attachSession = Effect.fn("test.attachSession")(function* (
  threadId: ThreadId,
  name: string,
  model = modelSelection.model,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const sessionId = ProviderSessionId.make(`session:${name}`);
  yield* projections.apply({
    id: eid(`event:session:${name}`),
    type: "provider-session.attached",
    threadId,
    occurredAt: now,
    payload: {
      id: sessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/repo",
      model,
      capabilities: CodexProviderCapabilitiesV2,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  return sessionId;
});

const applyProviderThread = Effect.fn("test.applyProviderThread")(function* (
  threadId: ThreadId,
  name: string,
  overrides: Partial<ProviderThreadRecord> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const id = overrides.id ?? ptid(`provider-thread:${name}`);
  yield* projections.apply({
    id: eid(`event:provider-thread:${name}`),
    type: "provider-thread.updated",
    threadId,
    driver,
    providerInstanceId: instanceId,
    occurredAt: now,
    payload: {
      id,
      driver,
      providerInstanceId: instanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    },
  });
  return id;
});

const makeProviderTurnEvent = (
  threadId: ThreadId,
  now: DateTime.Utc,
  payload: Partial<ProviderTurnRecord> & {
    readonly id: ProviderTurnId;
    readonly providerThreadId: ProviderThreadId;
    readonly nodeId: NodeId;
  },
  runId?: RunId,
): Extract<OrchestrationV2DomainEvent, { readonly type: "provider-turn.updated" }> => ({
  id: eid(nextTag("turn")),
  type: "provider-turn.updated",
  threadId,
  ...(runId ? { runId } : {}),
  occurredAt: now,
  payload: {
    runAttemptId: null,
    nativeTurnRef: null,
    ordinal: 1,
    status: "running",
    startedAt: now,
    completedAt: null,
    ...payload,
  },
});

const makeRuntimeRequestEvent = (
  threadId: ThreadId,
  now: DateTime.Utc,
  payload: Partial<OrchestrationV2RuntimeRequest> & {
    readonly id: RuntimeRequestId;
    readonly nodeId: NodeId;
    readonly kind: OrchestrationV2RuntimeRequest["kind"];
    readonly responseCapability: OrchestrationV2RuntimeRequest["responseCapability"];
  },
  runId?: RunId,
) =>
  ({
    id: eid(nextTag("req")),
    type: "runtime-request.updated" as const,
    threadId,
    ...(runId ? { runId } : {}),
    occurredAt: now,
    payload: {
      providerTurnId: null,
      nativeRequestRef: null,
      status: "pending" as const,
      createdAt: now,
      resolvedAt: null,
      ...payload,
    },
  }) satisfies OrchestrationV2DomainEvent;

const makeNodeEvent = (
  threadId: ThreadId,
  now: DateTime.Utc,
  payload: Partial<NodeRecord> & { readonly id: NodeId; readonly kind: NodeRecord["kind"] },
  extra: { readonly runId?: RunId; readonly driver?: ProviderDriverKind } = {},
): OrchestrationV2DomainEvent => ({
  id: eid(nextTag("node")),
  type: "node.updated",
  threadId,
  ...(extra.runId ? { runId: extra.runId } : {}),
  ...(extra.driver ? { nodeId: payload.id, driver: extra.driver } : {}),
  occurredAt: now,
  payload: {
    threadId,
    runId: extra.runId ?? null,
    parentNodeId: null,
    rootNodeId: payload.id,
    status: "completed",
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: null,
    ...payload,
  },
});

const makeRunEvent = (
  type: "run.created" | "run.updated",
  payload: OrchestrationV2Run,
  occurredAt: DateTime.Utc,
) =>
  ({
    id: eid(nextTag("run")),
    type,
    threadId: payload.threadId,
    runId: payload.id,
    occurredAt,
    payload,
  }) satisfies OrchestrationV2DomainEvent;

const makeRun = (
  id: RunId,
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id,
  threadId,
  ordinal: 1,
  providerInstanceId: instanceId,
  modelSelection,
  providerThreadId: null,
  userMessageId: mid(`message:${id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: "running",
  requestedAt: now,
  startedAt: now,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeItemBase = (
  id: TurnItemId,
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: {
    readonly runId?: RunId | null;
    readonly nodeId?: NodeId | null;
    readonly providerThreadId?: ProviderThreadId | null;
    readonly providerTurnId?: ProviderTurnId | null;
    readonly ordinal?: number;
    readonly status?: "waiting" | "running" | "completed";
    readonly title?: string | null;
    readonly completedAt?: DateTime.Utc | null;
  } = {},
) => ({
  id,
  threadId,
  runId: overrides.runId ?? null,
  nodeId: overrides.nodeId ?? null,
  providerThreadId: overrides.providerThreadId ?? null,
  providerTurnId: overrides.providerTurnId ?? null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: overrides.ordinal ?? 1,
  status: overrides.status ?? ("completed" as const),
  title: overrides.title ?? null,
  startedAt: now,
  completedAt: overrides.completedAt === undefined ? now : overrides.completedAt,
  updatedAt: now,
});

const seedActiveRun = Effect.fn("test.seedActiveRun")(function* (
  threadId: ThreadId,
  name: string,
  sessionId: ProviderSessionId,
  providerThreadId: ProviderThreadId,
) {
  const now = yield* DateTime.now;
  const [runId, nodeId, attemptId] = [
    rid(`run:${name}`),
    nid(`node:${name}`),
    raid(`attempt:${name}`),
  ];
  yield* applyEv(
    makeRunEvent(
      "run.created",
      makeRun(runId, threadId, now, {
        providerThreadId,
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
      }),
      now,
    ),
    makeProviderTurnEvent(
      threadId,
      now,
      {
        id: pturnId(`pturn:${name}`),
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: nativeRef("native:turn"),
      },
      runId,
    ),
  );
  return { runId, nodeId, attemptId, sessionId };
});

const seedUserInputQuestion = Effect.fn("test.seedUserInputQuestion")(function* (input: {
  readonly threadId: ThreadId;
  readonly key: string;
  readonly responseCapability: OrchestrationV2RuntimeRequest["responseCapability"];
  readonly questions: ReadonlyArray<UserInputQuestion>;
  readonly ordinal?: number;
}) {
  const now = yield* DateTime.now;
  const [requestId, nodeId, itemId] = [
    rrid(`req:${input.key}`),
    nid(`node:${input.key}`),
    tiid(`item:${input.key}`),
  ];
  const reqEv = makeRuntimeRequestEvent(input.threadId, now, {
    id: requestId,
    nodeId,
    kind: "user_input",
    responseCapability: input.responseCapability,
  });
  const pendingItem: Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }> = {
    ...makeItemBase(itemId, input.threadId, now, {
      nodeId,
      ordinal: input.ordinal ?? 1,
      status: "waiting",
      completedAt: null,
    }),
    type: "user_input_request",
    requestId,
    questions: input.questions,
  };
  yield* applyEv(
    reqEv,
    makeNodeEvent(input.threadId, now, {
      id: nodeId,
      kind: "user_input_request",
      status: "waiting",
      runtimeRequestId: requestId,
    }),
    {
      id: eid(nextTag("item")),
      type: "turn-item.updated",
      threadId: input.threadId,
      occurredAt: now,
      payload: pendingItem,
    },
  );
  return { requestId, nodeId, itemId, pendingRequest: reqEv.payload, pendingItem, now };
});

const seedDelegatedTask = Effect.fn("test.seedDelegatedTask")(function* (
  name: string,
  taskText: string,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const { threadId: parentThreadId } = yield* createThread(`${name}-parent`, { title: "Parent" });
  yield* dispatchMessage(parentThreadId, `${name}-start`, { text: `Delegate ${name}` });
  const parentRun = (yield* getProj(parentThreadId)).runs[0]!;
  yield* dispatch({
    type: "delegated_task.request",
    parentThreadId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task: taskText,
    completionWake: "settled_only",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
  });
  const task = (yield* getProj(parentThreadId)).subagents[0]!;
  const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs[0]!;
  return { parentThreadId, parentRun, task, childRun };
});

it.effect.each(
  (["provider.switch", "thread.model-selection.set"] as const).flatMap((type) =>
    [
      { active: true, selectionChange: "instance" },
      { active: false, selectionChange: "instance" },
      { active: true, selectionChange: "next-turn" },
      { active: true, selectionChange: "restart" },
    ].map((scenario) => ({ type, ...scenario })),
  ),
)("$type $selectionChange ($active)", ({ type, active, selectionChange }) =>
  Effect.gen(function* () {
    const { orchestrator } = yield* testEnv();
    const { threadId } = yield* createThread("instance-switch");
    const sessionId = yield* attachSession(threadId, "instance-switch");
    const providerThreadId = yield* applyProviderThread(threadId, "instance-switch", {
      providerSessionId: sessionId,
      nativeThreadRef: nativeRef("native:instance-switch"),
    });
    if (active) yield* seedActiveRun(threadId, "instance-switch", sessionId, providerThreadId);

    const before = yield* getProj(threadId);
    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    const commandId = cid("switch-instance");
    const target = {
      instanceId:
        selectionChange === "instance" ? ProviderInstanceId.make("codex-other") : instanceId,
      model: selectionChange === "instance" ? modelSelection.model : "gpt-6",
    };
    const outcome = yield* dispatch({
      type,
      commandId,
      threadId,
      modelSelection: target,
    }).pipe(Effect.result);
    const after = yield* getProj(threadId);
    if (active && selectionChange !== "next-turn") {
      assert.deepEqual(after, before);
      assert.deepEqual(yield* outboxRequests(commandId), []);
      assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
      assert.ok(Result.isFailure(outcome));
      assert.instanceOf(outcome.failure, Orchestrator.OrchestratorProviderSelectionBusyError);
    } else {
      assert.ok(Result.isSuccess(outcome));
      assert.deepEqual(after.thread.modelSelection, target);
      assert.equal(after.thread.providerInstanceId, target.instanceId);
      assert.deepEqual(after.runs, before.runs);
      assert.deepEqual(after.providerTurns, before.providerTurns);
    }
  }).pipe(
    Effect.provide(
      makeTestLayer({
        name: "instance-switch",
        adapters: [
          {
            ...adapter,
            planSelectionTransition: () =>
              Effect.succeed(
                selectionChange === "restart"
                  ? { type: "restart_session" as const }
                  : { type: "apply_on_next_turn" as const },
              ),
          },
          { ...adapter, instanceId: ProviderInstanceId.make("codex-other") },
        ],
      }),
    ),
  ),
);

it.layer(layerTest)("Orchestrator control reads", (it) => {
  it.effect(
    "records approval feedback and targets only its runtime request without dispatching a parent turn",
    () =>
      Effect.gen(function* () {
        const { projections, now } = yield* testEnv();
        const { threadId } = yield* createThread("approval-feedback", { title: "Parent" });
        const sessionId = yield* attachSession(threadId, "approval-feedback");
        for (const name of ["child", "other"]) {
          yield* applyEv(
            makeRuntimeRequestEvent(threadId, now, {
              id: rrid(name),
              nodeId: nid(`node:${name}`),
              kind: "command",
              responseCapability: {
                type: "live",
                providerSessionId: sessionId,
                supportsFeedback: name === "child",
              },
            }),
          );
        }
        const feedback = "Run it in a safer manner.";
        for (const [i, invalid] of [
          { requestId: rrid("other"), decision: "decline" as const, feedback },
          { requestId: rrid("child"), decision: "accept" as const, feedback },
          { requestId: rrid("child"), decision: "decline" as const, feedback: "  " },
        ].entries()) {
          const rejectedId = cid(`invalid-feedback:${i}`);
          assert.isTrue(
            Result.isFailure(
              yield* dispatch({
                type: "runtime-request.respond",
                commandId: rejectedId,
                threadId,
                ...invalid,
              }).pipe(Effect.result),
            ),
          );
          assert.deepEqual(yield* outboxRequests(rejectedId), []);
        }
        const commandId = cid("respond:approval-feedback");
        yield* dispatch({
          type: "runtime-request.respond",
          commandId,
          threadId,
          requestId: rrid("child"),
          decision: "decline",
          feedback,
        });
        const projection = yield* getProj(threadId);
        assert.equal(projection.runtimeRequests.find((r) => r.id === "child")?.feedback, feedback);
        assert.equal(projection.runtimeRequests.find((r) => r.id === "other")?.status, "pending");
        assert.equal(projection.messages.at(-1)?.text, feedback);
        const hasFeedback = (items: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>) =>
          items.some(
            ({ item }) =>
              item.type === "user_message" &&
              item.messageId === mid("approval-feedback:child") &&
              item.text === feedback,
          );
        assert.ok(hasFeedback(projection.visibleTurnItems));
        assert.ok(
          hasFeedback(
            (yield* projections.getTimelinePage(threadId, { limit: 20, view: "messages" })).items,
          ),
        );
        assert.equal(projection.runs.length, 0);
        assert.deepEqual(yield* outboxRequests(commandId), [
          {
            type: "runtime-request.respond",
            providerSessionId: sessionId,
            requestId: rrid("child"),
            decision: "decline",
            feedback,
          },
        ]);
      }),
  );

  it.effect(
    "a change to a thread's tool overrides waits for its work and replaces its session",
    () =>
      Effect.gen(function* () {
        const { now } = yield* testEnv();
        const { threadId } = yield* createThread("tool-overrides");
        const sessionId = yield* attachSession(threadId, "tool-overrides");
        const applyRequest = (status: "pending" | "resolved") =>
          applyEv(
            makeRuntimeRequestEvent(threadId, now, {
              id: rrid("tool-overrides"),
              nodeId: nid("node:tool-overrides"),
              kind: "command",
              status,
              responseCapability: {
                type: "live",
                providerSessionId: sessionId,
                supportsFeedback: false,
              },
              resolvedAt: status === "resolved" ? now : null,
            }),
          );
        const setOverrides = (id: string) =>
          dispatch({
            type: "thread.tool-overrides.set",
            commandId: cid(id),
            threadId,
            toolOverrides: { mcpServers: { github: true } },
          });

        yield* applyRequest("pending");
        assert.isTrue(
          Result.isFailure(yield* setOverrides("tool-overrides:busy").pipe(Effect.result)),
        );
        assert.deepEqual(yield* outboxRequests(cid("tool-overrides:busy")), []);

        yield* applyRequest("resolved");
        yield* setOverrides("tool-overrides:changed");
        assert.deepEqual((yield* getProj(threadId)).thread.toolOverrides, {
          mcpServers: { github: true },
        });
        assert.deepEqual(yield* outboxRequests(cid("tool-overrides:changed")), [
          {
            type: "provider-session.detach",
            providerSessionId: sessionId,
            detail: "Tools changed.",
          },
        ]);
        // The same switches again leave the session alone.
        yield* setOverrides("tool-overrides:unchanged");
        assert.deepEqual(yield* outboxRequests(cid("tool-overrides:unchanged")), []);
      }),
  );

  it.effect(
    "marks a never-visited thread's first completion unread and keeps future snooze on mark-unread",
    () =>
      Effect.gen(function* () {
        const { projections } = yield* testEnv();
        const { threadId } = yield* createThread("completion-watermark");
        assert.isNull((yield* getShell(threadId))?.lastVisitedAt);

        const bgDispatch = (id: ThreadId, name: string) =>
          dispatchMessage(id, name, {
            dispatchMode: { type: "defer_start" },
            createdBy: "agent",
            creationSource: "mcp",
          });
        yield* TestClock.adjust("1 second");
        const dispatchedAt = yield* DateTime.now;
        yield* bgDispatch(threadId, "first-watermark");
        yield* dispatch({
          type: "run.interrupt",
          threadId,
          runId: (yield* getProj(threadId)).runs[0]!.id,
        });
        // The run ends in the dispatch's millisecond and must still be unread.
        const ended = yield* getShell(threadId);
        assert.ok(ended?.lastVisitedAt && ended.latestRunCompletedAt);
        assert.equal(
          DateTime.toEpochMillis(ended.lastVisitedAt),
          DateTime.toEpochMillis(dispatchedAt) - 1,
        );
        assert.isAbove(
          DateTime.toEpochMillis(ended.latestRunCompletedAt),
          DateTime.toEpochMillis(ended.lastVisitedAt),
        );

        yield* TestClock.adjust("1 second");
        yield* bgDispatch(threadId, "second-watermark");
        assert.deepEqual((yield* getShell(threadId))?.lastVisitedAt, ended.lastVisitedAt);

        const { threadId: snoozedId } = yield* createThread("mark-unread-future-snooze");
        yield* bgDispatch(snoozedId, "snoozed-bg");
        yield* dispatch({
          type: "run.interrupt",
          threadId: snoozedId,
          runId: (yield* getProj(snoozedId)).runs[0]!.id,
        });
        const completedAt = (yield* getProj(snoozedId)).runs.at(-1)?.completedAt;
        assert.ok(completedAt);
        yield* TestClock.adjust("1 second");
        yield* dispatch({
          type: "thread.snooze",
          threadId: snoozedId,
          snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 60 })),
        });
        yield* TestClock.adjust("1 minute");
        yield* dispatch({
          type: "thread.visit",
          threadId: snoozedId,
          visitedAt: DateTime.formatIso(yield* DateTime.now),
        });
        const visited = yield* projections.getThread(snoozedId);
        assert.isNotNull(visited.snoozedUntil);
        yield* dispatch({ type: "thread.mark-unread", threadId: snoozedId });
        assert.deepEqual(yield* projections.getThread(snoozedId), {
          ...visited,
          lastVisitedAt: DateTime.subtract(completedAt, { milliseconds: 1 }),
        });
      }),
  );

  it.effect(
    "dispatches metadata, queue resume, request controls, and delete without hydrating unrelated history",
    () =>
      Effect.gen(function* () {
        const { orchestrator, projections, sql, now } = yield* testEnv();
        const nowIso = DateTime.formatIso(now);
        const { threadId } = yield* createThread("control-dispatch", { title: "Before" });
        for (const enabled of [false, true]) {
          yield* dispatch({ type: "thread.auto-settle.set", threadId, enabled });
          assert.equal((yield* getProj(threadId)).thread.autoSettleDisabledAt == null, enabled);
          assert.equal((yield* getShell(threadId))?.autoSettleDisabledAt == null, enabled);
        }
        yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json) VALUES ('obsolete', ${threadId}, NULL, NULL, 'assistant', 0, ${nowIso}, ${nowIso}, '{"obsolete":true}')`;
        assert.equal((yield* Effect.exit(getProj(threadId)))._tag, "Failure");
        yield* sql`UPDATE orchestration_v2_projection_messages SET role = 'user' WHERE message_id = 'obsolete'`;
        yield* dispatch({ type: "queue.resume", threadId });
        yield* sql`UPDATE orchestration_v2_projection_messages SET role = 'assistant' WHERE message_id = 'obsolete'`;
        yield* dispatch({ type: "thread.metadata.update", threadId, title: "After" });
        yield* dispatch({
          type: "thread.runtime-mode.set",
          threadId,
          runtimeMode: "approval-required",
        });
        yield* dispatch({
          type: "thread.model-selection.set",
          threadId,
          modelSelection: { ...modelSelection, model: "gpt-6" },
        });
        const sessionId = yield* attachSession(threadId, "control-dispatch", "gpt-6");

        for (const mode of ["live", "message"] as const) {
          const { requestId } = yield* seedUserInputQuestion({
            threadId,
            key: mode,
            ordinal: mode === "live" ? 1 : 2,
            responseCapability:
              mode === "live"
                ? { type: "live", providerSessionId: sessionId }
                : { type: "message" },
            // "invalid" keeps the value checks below from failing on the key instead.
            questions: ["text", "list", "codex", "invalid"].map((id) => ({
              id,
              header: id,
              question: id,
              options: [],
            })),
          });
          const answers = { text: "Blue", list: ["Red"], codex: { answers: ["Green"] } };
          const normalized = { ...answers, codex: ["Green"] };
          if (mode === "live") {
            const pending = yield* projections.getRuntimeResponseContext(threadId, requestId);
            const sequence = yield* orchestrator.getThreadEventSequence(threadId);
            for (const [i, value] of [
              null,
              42,
              { choice: "Blue" },
              ["Blue", 42],
              { answers: [42] },
            ].entries()) {
              const commandId = cid(`invalid-answer:${i}`);
              assert.isTrue(
                Result.isFailure(
                  yield* dispatch({
                    type: "runtime-request.respond",
                    commandId,
                    threadId,
                    requestId,
                    answers: { ...answers, invalid: value },
                  }).pipe(Effect.result),
                ),
              );
              assert.deepEqual(
                yield* projections.getRuntimeResponseContext(threadId, requestId),
                pending,
              );
              assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
              assert.deepEqual(yield* outboxRequests(commandId), []);
            }
            yield* dispatch({
              type: "thread.snooze",
              threadId,
              snoozedUntil: "2099-07-25T09:00:00.000Z",
            });
          }
          const respondId = cid(`respond:${mode}`);
          yield* dispatch(
            mode === "live"
              ? {
                  type: "runtime-request.respond",
                  commandId: respondId,
                  threadId,
                  requestId,
                  answers,
                }
              : { type: "thread.user-input.dismiss", commandId: respondId, threadId, requestId },
          );
          assert.equal(
            (yield* projections.getRuntimeRequest(threadId, requestId))?.status,
            "resolved",
          );
          const response = yield* projections.getRuntimeResponseContext(threadId, requestId);
          assert.equal(response.node?.status, mode === "live" ? "completed" : "cancelled");
          assert.equal(response.item?.status, mode === "live" ? "completed" : "cancelled");
          if (mode === "live") {
            assert.deepInclude(yield* projections.getThread(threadId), {
              snoozedUntil: null,
              snoozedAt: null,
            });
            assert.deepEqual(response.request?.answers, normalized);
            if (response.item?.type === "user_input_request") {
              assert.deepEqual(response.item.questionAnswer?.answers, normalized);
            }
            assert.deepEqual(yield* outboxRequests(respondId), [
              {
                type: "runtime-request.respond",
                providerSessionId: sessionId,
                requestId,
                answers: normalized,
              },
            ]);
          }
        }
        yield* dispatch({ type: "thread.metadata.update", threadId, worktreePath: "/new-repo" });
        const thread = yield* projections.getThread(threadId);
        assert.deepInclude(thread, { title: "After", runtimeMode: "approval-required" });
        assert.equal(thread.modelSelection.model, "gpt-6");
        assert.deepEqual(
          (yield* projections.getThreadProviderContext(threadId)).providerSessions,
          [],
        );

        yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, type, status, ordinal, updated_at, payload_json) VALUES ('obsolete-output', ${threadId}, NULL, NULL, NULL, NULL, 'command_execution', 'completed', 900, ${nowIso}, '{"obsolete":true}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_plans (plan_id, thread_id, run_id, node_id, kind, status, payload_json) VALUES ('obsolete-plan', ${threadId}, NULL, 'old-node', 'proposed', 'completed', '{"obsolete":true}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_context_handoffs (context_handoff_id, thread_id, target_run_id, to_provider_thread_id, strategy, status, updated_at, payload_json) VALUES ('obsolete-handoff', ${threadId}, 'old-run', 'old-provider-thread', 'full_thread_summary', 'ready', ${nowIso}, '{"obsolete":true}')`;
        for (const status of [
          "resolved_native",
          "resolved_portable",
          "failed",
          "consumed",
          "superseded",
        ]) {
          yield* sql`INSERT INTO orchestration_v2_projection_context_transfers (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json) VALUES (${`obsolete-transfer:${status}`}, 'old-source', ${threadId}, NULL, 'merge_back', ${status}, ${nowIso}, '{"obsolete":true}')`;
        }
        assert.equal(
          (yield* Effect.exit(projections.getThreadRecords(threadId, ["contextTransfers"])))._tag,
          "Failure",
        );
        yield* sql`INSERT INTO orchestration_v2_projection_subagents (subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id, child_thread_id, origin, status, updated_at, payload_json, completion_delivery_state) VALUES ('obsolete-task', ${threadId}, 'old-run', 'old-node', 'codex', 'obsolete-task-thread', 'old-child', 'app_owned', 'completed', ${nowIso}, '{"obsolete":true}', 'delivered')`;
        yield* sql`INSERT INTO orchestration_v2_projection_nodes (node_id, thread_id, run_id, root_node_id, kind, status, payload_json) VALUES ('obsolete-task', ${threadId}, 'old-run', 'old-node', 'subagent', 'completed', '{"obsolete":true}'), ('obsolete-tool-call', ${threadId}, 'old-run', 'old-node', 'tool_call', 'completed', '{"obsolete":true}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json) VALUES ('obsolete-attempt', ${threadId}, 'old-run', 1, 'old-node', 'codex', 'old-provider-thread', 'completed', '{"obsolete":true}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, provider, status, updated_at, payload_json) VALUES ('obsolete-task-thread', 'old-child', 'codex', 'idle', ${nowIso}, '{"obsolete":true}')`;
        yield* dispatchMessage(threadId, "fresh-input", {
          text: "Continue",
          dispatchMode: { type: "defer_start" },
        });
        const fresh = yield* projections.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["user_message"],
        });
        assert.isAbove(fresh.turnItems.at(-1)!.ordinal, 900);
        // Archive and deletion read transfer/subagent history for side chats and tasks, never finished runs' attempts or tool calls.
        yield* sql`DELETE FROM orchestration_v2_projection_context_transfers WHERE target_thread_id = ${threadId}`;
        yield* dispatch({ type: "thread.archive", threadId });
        yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = 'obsolete-task'`;
        yield* dispatch({ type: "thread.delete", threadId });
        assert.isNotNull((yield* projections.getThread(threadId)).deletedAt);
      }),
  );

  it.effect("implements a proposed plan that the command projection leaves out", () =>
    Effect.gen(function* () {
      const { projections, now } = yield* testEnv();
      const planId = PlanId.make("plan:implement-plan");
      const { threadId } = yield* createThread("implement-plan", { interactionMode: "plan" });
      yield* projections.apply({
        id: eid("plan:implement-plan"),
        type: "plan.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: planId,
          threadId,
          runId: null,
          nodeId: nid("node:implement-plan"),
          kind: "proposed_plan",
          status: "active",
          markdown: "# Plan\n\n1. Do the thing.",
        },
      });
      yield* dispatchMessage(threadId, "implement-plan-input", {
        text: "Implement the plan.",
        sourcePlanRef: { threadId, planId },
        dispatchMode: { type: "defer_start" },
      });
      assert.equal((yield* projections.getPlan(threadId, planId))?.status, "completed");
    }),
  );

  it.effect("settles only the stopped run's background work, once", () =>
    Effect.gen(function* () {
      const { now } = yield* testEnv();
      const { threadId } = yield* createThread("settle-binding");
      const providerThreadId = yield* applyProviderThread(threadId, "settle-binding", {
        lastRunOrdinal: 2,
      });
      const commandItem = (ordinal: number) => tiid(`sb-item:${ordinal}`);
      const applyCommand = (ordinal: number, runOrdinal = ordinal) =>
        applyEv({
          id: eid(nextTag("item")),
          type: "turn-item.updated",
          threadId,
          runId: rid(`sb-run:${runOrdinal}`),
          occurredAt: now,
          payload: {
            ...makeItemBase(commandItem(ordinal), threadId, now, {
              runId: rid(`sb-run:${runOrdinal}`),
              nodeId: nid(`sb-node:${runOrdinal}`),
              providerThreadId,
              providerTurnId: pturnId(`sb-turn:${runOrdinal}`),
              ordinal: ordinal * 10,
              status: "running",
              title: `Background command ${ordinal}`,
              completedAt: null,
            }),
            type: "command_execution",
            input: `sleep ${ordinal}`,
          },
        });
      for (const ordinal of [1, 2]) {
        const [runId, attemptId, nodeId, providerTurnId] = [
          rid(`sb-run:${ordinal}`),
          raid(`sb-att:${ordinal}`),
          nid(`sb-node:${ordinal}`),
          pturnId(`sb-turn:${ordinal}`),
        ];
        yield* applyEv(
          makeRunEvent(
            "run.created",
            makeRun(runId, threadId, now, {
              ordinal,
              providerThreadId,
              rootNodeId: nodeId,
              activeAttemptId: attemptId,
              status: "completed",
              completedAt: now,
            }),
            now,
          ),
          {
            id: eid(nextTag("attempt")),
            type: "run-attempt.created",
            threadId,
            occurredAt: now,
            payload: {
              id: attemptId,
              runId,
              attemptOrdinal: 1,
              rootNodeId: nodeId,
              providerInstanceId: instanceId,
              providerThreadId,
              providerTurnId,
              reason: "initial",
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
          makeProviderTurnEvent(threadId, now, {
            id: providerTurnId,
            providerThreadId,
            nodeId,
            runAttemptId: attemptId,
            ordinal,
            status: "completed",
            completedAt: now,
          }),
        );
        yield* applyCommand(ordinal);
      }
      const itemStatuses = Effect.map(getProj(threadId), (p) =>
        p.turnItems
          .flatMap((i) => (i.type === "command_execution" ? [`${i.id}:${i.status}`] : []))
          .toSorted(),
      );
      const settle = {
        type: "thread.background-work.settle",
        commandId: cid("stop-run-1:bg"),
        threadId,
        providerThreadId,
        providerTurnId: pturnId("sb-turn:1"),
      } as const;
      yield* dispatch(settle);
      assert.deepEqual(yield* itemStatuses, [
        `${commandItem(1)}:interrupted`,
        `${commandItem(2)}:running`,
      ]);

      const emptySettle = { ...settle, commandId: cid("stop-run-1-again:bg") };
      assert.lengthOf((yield* dispatch(emptySettle)).storedEvents, 0);
      yield* applyCommand(3, 1);
      assert.lengthOf((yield* dispatch(emptySettle)).storedEvents, 0);
      assert.deepEqual(yield* itemStatuses, [
        `${commandItem(1)}:interrupted`,
        `${commandItem(2)}:running`,
        `${commandItem(3)}:running`,
      ]);
    }),
  );

  it.effect(
    "preserves distinct provider-thread records when reimporting a deleted native session",
    () =>
      Effect.gen(function* () {
        const { projections } = yield* testEnv();
        const ref = nativeRef("native-reimport");
        const { threadId: original } = yield* createThread("native-import-original", {
          runtimeMode: "approval-required",
          importedNativeThread: { ref },
        });
        const originalPt = (yield* projections.getThreadRecords(original, ["providerThreads"]))
          .providerThreads[0]?.id;
        yield* dispatch({ type: "thread.delete", threadId: original });
        const { threadId: replacement } = yield* createThread("native-import-replacement", {
          runtimeMode: "approval-required",
          importedNativeThread: { ref },
        });

        const retained = yield* projections.getThreadRecords(original, ["providerThreads"]);
        const imported = yield* projections.getThreadRecords(replacement, ["providerThreads"]);
        assert.lengthOf(retained.providerThreads, 1);
        assert.lengthOf(imported.providerThreads, 1);
        assert.equal(retained.providerThreads[0]?.id, originalPt);
        assert.equal(retained.thread.activeProviderThreadId, originalPt);
        assert.notEqual(imported.providerThreads[0]?.id, originalPt);
        assert.equal(imported.thread.activeProviderThreadId, imported.providerThreads[0]?.id);
        assert.deepEqual(imported.providerThreads[0]?.nativeThreadRef, ref);
      }),
  );

  it.effect(
    "replays thread.create receipts and rejects duplicate thread ids with clean spans",
    () =>
      Effect.gen(function* () {
        const { orchestrator, projections } = yield* testEnv();
        const failedSpans: Array<string> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (time, exit) => {
              end(time, exit);
              if (Exit.isFailure(exit)) failedSpans.push(span.name);
            };
            return span;
          },
        });
        const { threadId: plainId, result: plainOriginal } = yield* createThread("receipt-replay", {
          commandId: cid("create:receipt-replay"),
          title: "Original",
        });
        const plainBefore = yield* projections.getThread(plainId);
        // Marked so client analytics do not count the retry again.
        const retried = yield* createThread("receipt-replay", {
          commandId: cid("create:receipt-replay"),
          title: "Original",
        });
        assert.deepEqual(retried.result, { ...plainOriginal, replayed: true });
        assert.deepEqual(yield* projections.getThread(plainId), plainBefore);
        assert.equal(yield* orchestrator.getThreadEventSequence(plainId), plainOriginal.sequence);

        const { threadId, result: original } = yield* createThread("duplicate-create", {
          title: "Original",
          importedNativeThread: { ref: nativeRef("native-original") },
        }).pipe(Effect.withTracer(tracer));
        // The id check expects a miss; a failed span there reads as an error in Tempo.
        assert.deepEqual(failedSpans, []);
        const before = yield* projections.getThread(threadId);
        assert.isNotNull(before.activeProviderThreadId);

        yield* TestClock.adjust("1 second");
        const dup = () =>
          createThread("duplicate-create", {
            commandId: cid("duplicate:duplicate-create"),
            title: "Replacement",
          });
        const refused = yield* dup().pipe(Effect.flip);
        assert.equal(refused._tag, "OrchestratorThreadAlreadyExistsError");
        assert.equal(refused.message, `Thread ${threadId} already exists. Use a new thread id.`);
        assert.deepEqual(yield* projections.getThread(threadId), before);
        assert.equal(yield* orchestrator.getThreadEventSequence(threadId), original.sequence);

        const retriedDup = yield* dup().pipe(Effect.flip);
        assert.equal(retriedDup._tag, "OrchestratorCommandPreviouslyRejectedError");
        assert.include(retriedDup.message, refused.message);
      }),
  );

  it.effect("records a new thread and delegates work without reading the parent's history", () =>
    Effect.gen(function* () {
      const { orchestrator, projections, eventSink, sql, now } = yield* testEnv();
      const { threadId: parentThreadId } = yield* createThread("long-parent", {
        title: "Parent",
      });
      yield* dispatchMessage(parentThreadId, "long-parent", { text: "Delegate the work" });
      const parent = yield* projections.getThreadRecords(parentThreadId, [
        "runs",
        "attempts",
        "providerThreads",
      ]);
      const parentRun = parent.runs[0]!;
      const providerTurnId = pturnId("provider-turn:long-parent");
      yield* applyEv(
        {
          id: eid(nextTag("pt")),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: { ...parent.providerThreads[0]!, nativeThreadRef: nativeRef("native:parent") },
        },
        // A steered run: its attempt points at a provider turn that another attempt started.
        makeProviderTurnEvent(
          parentThreadId,
          now,
          {
            id: providerTurnId,
            providerThreadId: parentRun.providerThreadId!,
            nodeId: parentRun.rootNodeId!,
            nativeTurnRef: nativeRef("native:parent:turn"),
          },
          parentRun.id,
        ),
        {
          id: eid(nextTag("attempt")),
          type: "run-attempt.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: { ...parent.attempts[0]!, providerTurnId },
        },
      );

      // Exclude the recovery work around these operations.
      const measuredSpans = [
        "orchestrationV2.dispatch.delegatedTaskRequest",
        "orchestrationV2.dispatch.createdThreadRecord",
        "Orchestrator.finalizeAppOwnedSubagent",
        "test.followUp",
      ];
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const recordStatements = Effect.provideService(
        Statement.CurrentTransformer,
        (statement, _make, _fiber, span) => {
          for (
            let cur = Option.some<Tracer.AnySpan>(span);
            Option.isSome(cur) && cur.value._tag === "Span";
            cur = cur.value.parent
          ) {
            if (measuredSpans.includes(cur.value.name)) {
              statements.push(statement.compile());
              break;
            }
          }
          return Effect.succeed(statement);
        },
      );
      yield* dispatch({
        type: "delegated_task.request",
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Do the work",
        completionWake: "always",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      }).pipe(recordStatements);
      const started = yield* projections.getThreadRecords(parentThreadId, [
        "subagents",
        "turnItems",
      ]);
      const task = started.subagents[0]!;
      const childThreadId = task.childThreadId!;
      assert.equal(
        started.turnItems.find((i) => i.type === "subagent")?.providerTurnId,
        providerTurnId,
      );
      const child = yield* projections.getThreadRecords(childThreadId, [
        "runs",
        "contextTransfers",
      ]);
      const spawnPoint = child.contextTransfers[0]?.sourcePoint;
      assert.deepEqual(
        [spawnPoint?.providerThreadRef, spawnPoint?.providerTurnRef],
        [nativeRef("native:parent"), nativeRef("native:parent:turn")],
      );
      const recorded = yield* dispatch({
        type: "thread.created.record",
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        targetThreadId: childThreadId,
        targetRunId: child.runs[0]!.id,
      }).pipe(recordStatements);
      assert.deepInclude(recorded.storedEvents[0]?.event.payload, {
        type: "thread_created",
        providerTurnId,
        targetRunId: child.runs[0]!.id,
      });

      yield* eventSink.write({
        commandId: cid("command:runtime-reconcile:long-parent"),
        events: [
          makeRunEvent(
            "run.updated",
            { ...child.runs[0]!, status: "completed", completedAt: now },
            now,
          ),
        ],
      });
      yield* orchestrator.recoverDelegatedTasks.pipe(recordStatements);
      const finished = yield* projections.getThreadRecords(parentThreadId, [
        "subagents",
        "nodes",
        "turnItems",
        "runs",
      ]);
      assert.deepEqual(
        [
          finished.subagents[0]?.status,
          finished.subagents[0]?.completionDelivery?.state,
          finished.nodes.find((n) => n.id === task.id)?.status,
          finished.turnItems.find((i) => i.type === "subagent")?.status,
          finished.runs[0]?.delegatedCompletion?.delivery?.taskIds,
        ],
        ["completed", "claimed", "completed", "completed", [task.id]],
      );

      // A person's follow-up to the finished child binds a new task to the parent's running run.
      yield* dispatchMessage(childThreadId, "long-parent:follow-up", {
        text: "One more thing",
      }).pipe(Effect.withSpan("test.followUp"), recordStatements);
      const followedUp = yield* projections.getThreadRecords(parentThreadId, [
        "subagents",
        "turnItems",
      ]);
      const followUp = followedUp.subagents.find((c) => c.id !== task.id);
      assert.deepEqual(
        [
          followUp?.runId,
          followedUp.turnItems.find((i) => i.type === "subagent" && i.subagentId === followUp?.id)
            ?.providerTurnId,
        ],
        [parentRun.id, providerTurnId],
      );

      // SQLite VM steps must stay flat as parent history grows.
      const copyPath = "file:/delegated-task-reads?vfs=memdb";
      using copy = new NodeSqlite.DatabaseSync(copyPath);
      yield* sql`VACUUM INTO ${copyPath}`;
      const reads = statements.filter(
        ([query]) => /^\s*(SELECT|WITH)\b/.test(query) && !query.includes("COUNT(*)"),
      );
      const readSteps = () =>
        reads.reduce((steps, [query, params]) => {
          const stmt = copy.prepare(query);
          stmt.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
          return steps + stmt.stat("vmStep");
        }, 0);
      const shortSteps = readSteps();
      assert.isAbove(shortSteps, 0);
      const addHistory = (table: string, key: string, renamed: ReadonlyArray<string> = []) => {
        const name = `orchestration_v2_projection_${table}`;
        const cols = copy
          .prepare(`SELECT name FROM pragma_table_info('${name}')`)
          .all()
          .map((c) => String(c.name));
        const vals = cols.map((c) =>
          c === key || renamed.includes(c)
            ? `CASE WHEN ${c} = '${parentThreadId}' THEN ${c} ELSE ${c} || ':history:' || history.n END`
            : c === "ordinal"
              ? "ordinal + history.n"
              : c,
        );
        copy.exec(
          `WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 300) INSERT INTO ${name} (${cols.join(", ")}) SELECT ${vals.join(", ")} FROM ${name}, history WHERE '${parentThreadId}' IN (${cols.filter((c) => c.endsWith("thread_id")).join(", ")})`,
        );
      };
      addHistory("nodes", "node_id");
      addHistory("turn_items", "turn_item_id", ["node_id"]);
      addHistory("subagents", "subagent_id", ["child_thread_id"]);
      addHistory("context_transfers", "context_transfer_id", [
        "source_thread_id",
        "target_thread_id",
      ]);
      addHistory("runs", "run_id");
      copy.exec(
        `UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = requested_at WHERE run_id LIKE '%:history:%'`,
      );
      addHistory("run_attempts", "attempt_id", ["run_id"]);
      addHistory("messages", "message_id");
      addHistory("provider_turns", "provider_turn_id", ["run_attempt_id"]);
      assert.isAtMost(readSteps(), shortSteps * 1.1);
    }),
  );

  it.effect("explicit settle clears snooze atomically and stays idempotent after re-snoozing", () =>
    Effect.gen(function* () {
      const { projections, eventSink, now } = yield* testEnv();
      const { threadId } = yield* createThread("settle-snoozed");
      const settledAt = DateTime.add(now, { seconds: 1 });
      const snoozedUntil = DateTime.add(now, { hours: 1 });
      for (const round of [1, 2]) {
        yield* dispatch({
          type: "thread.snooze",
          threadId,
          snoozedUntil: DateTime.formatIso(snoozedUntil),
        });
        assert.deepInclude(yield* projections.getThread(threadId), {
          snoozedUntil,
          snoozedAt: yield* DateTime.now,
        });
        yield* TestClock.adjust("1 second");
        const commandId = cid(`settle-snoozed-${round}`);
        yield* dispatch({ type: "thread.settle", commandId, threadId });
        const expected = {
          settledOverride: "settled",
          settledAt,
          snoozedUntil: null,
          snoozedAt: null,
          updatedAt: yield* DateTime.now,
        } as const;
        const committed = yield* eventSink.readByCommandId({ commandId }).pipe(Stream.runCollect);
        assert.lengthOf(committed, 1);
        assert.equal(committed[0]?.event.type, "thread.settled");
        assert.deepInclude(committed[0]?.event.payload, expected);
        const settled = yield* getShell(threadId);
        assert.deepInclude(settled, expected);
        assert.deepInclude((yield* getProj(threadId)).thread, expected);

        yield* TestClock.adjust("1 second");
        yield* dispatch({ type: "thread.settle", threadId });
        assert.deepEqual(yield* getShell(threadId), settled);
      }
      yield* dispatch({ type: "thread.unsettle", threadId, reason: "user" });
      const active = {
        settledOverride: "active",
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
      } as const;
      assert.deepInclude(yield* getShell(threadId), active);
      assert.deepInclude((yield* getProj(threadId)).thread, active);

      // Undo of a settle restores the cleared Active anchor instead of stamping a new one.
      for (const restoreUnsettledAt of [DateTime.formatIso(now), null]) {
        yield* TestClock.adjust("1 second");
        yield* dispatch({ type: "thread.settle", threadId });
        yield* dispatch({
          type: "thread.unsettle",
          threadId,
          reason: "user",
          restoreUnsettledAt,
        });
        assert.deepInclude(yield* getShell(threadId), {
          ...active,
          unsettledAt: restoreUnsettledAt === null ? null : now,
        });
      }
    }),
  );

  it.effect("queue commands and run.interrupt do not walk a long thread's history", () =>
    Effect.gen(function* () {
      const { projections, sql, now } = yield* testEnv();
      const { threadId } = yield* createThread("long-history-reads");
      const providerThreadId = yield* applyProviderThread(threadId, "long-history-reads", {
        lastRunOrdinal: 4,
        pendingBackgroundTasks: [],
      });
      const send = (name: string) =>
        dispatchMessage(threadId, `long-history-reads:${name}`, {
          // A compacting target lets promote skip it without a live provider session.
          text: name === "active" ? "/compact" : `Request ${name}`,
          dispatchMode: { type: "defer_start" },
        });
      const nextOrdinal = Effect.map(
        sql<{
          readonly ordinal: number;
        }>`SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`,
        ([row]) => row!.ordinal,
      );
      for (const name of ["1", "2", "3", "active"]) {
        yield* send(name);
        const run = (yield* getProj(threadId)).runs.at(-1)!;
        const active = name === "active";
        yield* applyEv(
          makeRunEvent(
            "run.updated",
            {
              ...run,
              providerThreadId,
              status: active ? "running" : "completed",
              queuePosition: null,
              startedAt: now,
              completedAt: active ? null : now,
            },
            now,
          ),
        );
        if (active) continue;
        const [toolNodeId, msgNodeId, replyId] = [
          nid(`node:lh:${name}:tool`),
          nid(`node:lh:${name}:msg`),
          mid(`msg:lh:${name}:reply`),
        ];
        const mkNode = (id: NodeId, kind: "tool_call" | "assistant_message") =>
          makeNodeEvent(
            threadId,
            now,
            {
              id,
              rootNodeId: run.rootNodeId!,
              parentNodeId: run.rootNodeId,
              kind,
              providerThreadId,
              completedAt: now,
            },
            { runId: run.id, driver },
          );
        const mkItem = (
          nodeId: NodeId,
          payload: OrchestrationV2TurnItem,
        ): OrchestrationV2DomainEvent => ({
          id: eid(nextTag("item")),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          nodeId,
          driver,
          occurredAt: now,
          payload,
        });
        yield* applyEv(
          mkNode(toolNodeId, "tool_call"),
          mkNode(msgNodeId, "assistant_message"),
          {
            id: eid(nextTag("msg")),
            type: "message.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: replyId,
              threadId,
              runId: run.id,
              nodeId: msgNodeId,
              createdBy: "agent",
              creationSource: "server",
              role: "assistant",
              text: `Reply ${name}`,
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          },
          mkItem(toolNodeId, {
            ...makeItemBase(tiid(`item:lh:${name}:cmd`), threadId, now, {
              runId: run.id,
              nodeId: toolNodeId,
              providerThreadId,
              ordinal: yield* nextOrdinal,
              title: "command",
            }),
            type: "command_execution",
            input: "cat build.log",
          }),
          mkItem(msgNodeId, {
            ...makeItemBase(tiid(`item:lh:${name}:reply`), threadId, now, {
              runId: run.id,
              nodeId: msgNodeId,
              providerThreadId,
              ordinal: yield* nextOrdinal,
            }),
            type: "assistant_message",
            messageId: replyId,
            text: `Reply ${name}`,
            streaming: false,
          }),
        );
      }
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
      const oldRun = runs[0]!;
      const activeRun = {
        ...runs.at(-1)!,
        delegatedCompletion: { disposition: "open", nextGeneration: 1, delivery: null },
      } satisfies OrchestrationV2Run;
      yield* applyEv(
        makeRunEvent("run.updated", activeRun, now),
        makeProviderTurnEvent(
          threadId,
          now,
          {
            id: pturnId("provider-turn:long-history"),
            providerThreadId,
            nodeId: activeRun.rootNodeId!,
            runAttemptId: activeRun.activeAttemptId!,
            nativeTurnRef: nativeRef("native:long-history"),
            ordinal: 4,
          },
          activeRun.id,
        ),
      );

      const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
      const stopReads: typeof statements = [];
      const observe: Statement.Transformer = (statement) => {
        const compiled = statement.compile();
        if (
          /_(nodes|turn_items)\b/.test(compiled[0]) &&
          /payload_json|GROUP BY/.test(compiled[0])
        ) {
          statements.push(compiled);
        }
        if (
          /^\s*SELECT payload_json\s+FROM orchestration_v2_projection_(runs|messages)\b/.test(
            compiled[0],
          )
        ) {
          stopReads.push(compiled);
        }
        return Effect.succeed(statement);
      };
      const historyWalks = Effect.fnUntraced(function* (commandType: string) {
        const walks: Array<string> = [];
        for (const [query, params] of statements.splice(0)) {
          const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
          for (const { detail } of plan) {
            if (
              (detail.includes("TEMP B-TREE FOR GROUP BY") && query.includes("json_each")) ||
              (/^SEARCH .*(node|turn_item).* \(thread_id=\?\)$/.test(detail) &&
                !detail.includes("USING COVERING INDEX") &&
                !detail.includes("failed_error_idx") &&
                !(detail.includes("message_ordinal_idx") && !query.includes("json_each"))) ||
              /^SEARCH .*runs.* \(status=\?\)$/.test(detail) ||
              (/^SEARCH .*turn_items USING INDEX .* \(thread_id=\? AND type=\?\)$/.test(detail) &&
                query.includes("status IN"))
            ) {
              walks.push(`${commandType}: ${detail}\n  in: ${query.replace(/\s+/g, " ").trim()}`);
            }
          }
        }
        return walks;
      });
      const observed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provideService(Statement.CurrentTransformer, observe));

      yield* observed(send("queued"));
      const walks = yield* historyWalks("message.dispatch");
      const queuedRun = (yield* getProj(threadId)).runs.at(-1)!;
      assert.equal(queuedRun.status, "queued");
      yield* observed(
        dispatch({
          type: "queued-run.edit",
          threadId,
          runId: queuedRun.id,
          text: "Request queued, edited",
        }),
      );
      walks.push(...(yield* historyWalks("queued-run.edit")));
      yield* observed(
        dispatch({
          type: "queued-message.promote-to-steer",
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: activeRun.id,
        }),
      );
      walks.push(...(yield* historyWalks("queued-message.promote-to-steer")));
      yield* send("cancelled");
      const cancelledRun = (yield* getProj(threadId)).runs.at(-1)!;
      assert.equal(cancelledRun.status, "queued");
      statements.splice(0);
      yield* observed(dispatch({ type: "queued-run.cancel", threadId, runId: cancelledRun.id }));
      walks.push(...(yield* historyWalks("queued-run.cancel")));
      stopReads.length = 0;
      const result = yield* observed(
        dispatch({ type: "run.interrupt", threadId, runId: activeRun.id, holdQueue: true }),
      );
      assert.isTrue(
        result.storedEvents.some(
          ({ event }) =>
            event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request",
        ),
      );
      for (const [query, params] of stopReads) {
        for (const row of yield* sql.unsafe<{ payload_json: string }>(query, params)) {
          assert.notInclude([oldRun.id, oldRun.userMessageId], JSON.parse(row.payload_json).id);
        }
      }
      walks.push(...(yield* historyWalks("run.interrupt")));

      const after = yield* getProj(threadId);
      assert.deepEqual(
        after.messages.filter((m) => m.role === "user").map((m) => m.text),
        [
          "Request 1",
          "Request 2",
          "Request 3",
          "/compact",
          "Request cancelled",
          "Request queued, edited",
        ],
      );
      assert.deepEqual(
        after.providerThreads.map((pt) => pt.id),
        [providerThreadId],
      );
      assert.deepEqual(walks, [], walks.join("\n"));
    }),
  );

  it.effect(
    "binding a worktree while a run is active does not detach the run's provider session",
    () =>
      Effect.gen(function* () {
        const { threadId } = yield* createThread("bind-active", {
          createdBy: "agent",
          creationSource: "mcp",
        });
        const sessionId = yield* attachSession(threadId, "bind-active");
        const providerThreadId = yield* applyProviderThread(threadId, "bind-active", {
          providerSessionId: sessionId,
          nativeThreadRef: nativeRef("native:bind-active"),
          status: "active",
        });
        const { runId } = yield* seedActiveRun(
          threadId,
          "bind-active",
          sessionId,
          providerThreadId,
        );

        const commandId = cid("bind-active:workspace");
        yield* dispatch({
          type: "thread.metadata.update",
          commandId,
          threadId,
          worktreePath: "/repo-worktrees/t3-bind-active",
        }).pipe(Effect.result);

        assert.deepEqual(
          (yield* outboxRequests(commandId)).filter((r) => r.type === "provider-session.detach"),
          [],
        );
        assert.equal(
          (yield* getProj(threadId)).runs.find((c) => c.id === runId)?.status,
          "running",
        );
      }),
  );

  it.effect(
    "validates live question answer keys and preserves answers after provider resolution",
    () =>
      Effect.gen(function* () {
        const { projections } = yield* testEnv();
        const { threadId } = yield* createThread("live-answer-kept");
        const sessionId = yield* attachSession(threadId, "live-answer-kept");
        const questionId = "Which colour should the button be?";
        const { requestId, nodeId, itemId, pendingRequest, pendingItem, now } =
          yield* seedUserInputQuestion({
            threadId,
            key: "live-answer-kept",
            responseCapability: { type: "live", providerSessionId: sessionId },
            questions: [
              {
                id: questionId,
                header: "Colour",
                question: questionId,
                options: [
                  { label: "Red", description: "Red" },
                  { label: "Green", description: "Green" },
                ],
                multiSelect: false,
              },
            ],
          });

        const badCmd = cid("respond-unknown-answer-key");
        assert.isTrue(
          Result.isFailure(
            yield* dispatch({
              type: "runtime-request.respond",
              commandId: badCmd,
              threadId,
              requestId,
              answers: { [`"${questionId}"`]: "Green" },
            }).pipe(Effect.result),
          ),
        );
        assert.equal(
          (yield* projections.getRuntimeRequest(threadId, requestId))?.status,
          "pending",
        );
        assert.deepEqual(yield* outboxRequests(badCmd), []);

        const answers = { [questionId]: "Green" };
        yield* dispatch({
          type: "runtime-request.respond",
          threadId,
          requestId,
          answers,
          createdBy: "user",
          creationSource: "web",
        });

        // A live adapter (Pi) reports the resolution from its own copy of the request and item.
        yield* writeEv(
          {
            id: eid(nextTag("req")),
            type: "runtime-request.updated",
            threadId,
            nodeId,
            occurredAt: now,
            payload: { ...pendingRequest, status: "resolved", resolvedAt: now },
          },
          {
            id: eid(nextTag("item")),
            type: "turn-item.updated",
            threadId,
            nodeId,
            occurredAt: now,
            payload: { ...pendingItem, status: "completed", completedAt: now, updatedAt: now },
          },
        );
        assert.deepEqual(
          (yield* projections.getRuntimeRequest(threadId, requestId))?.answers,
          answers,
        );
        const projection = yield* getProj(threadId);
        const reply = projection.messages.find((m) => m.role === "user");
        assert.deepInclude(reply, {
          text: `${questionId}\nGreen`,
          createdBy: "user",
          creationSource: "web",
        });
        assert.isTrue(
          projection.turnItems.some(
            (c) => c.type === "user_message" && c.messageId === reply?.id && c.createdBy === "user",
          ),
        );
        const item = projection.turnItems.find((c) => c.id === itemId);
        assert.equal(item?.type, "user_input_request");
        if (item?.type === "user_input_request")
          assert.deepEqual(item.questionAnswer?.answers, answers);
      }),
  );
});

it.layer(layerReactorTest)("DelegatedTaskQuestionReactor", (it) => {
  const writeAndHandle = Effect.fn("test.writeAndHandle")(function* (
    ...events: ReadonlyArray<OrchestrationV2DomainEvent>
  ) {
    yield* (yield* EventSink.EventSinkV2).write({ events });
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    for (const event of events) yield* reactor.handle(event);
  });

  const makeQuestion = (
    childThreadId: ThreadId,
    run: OrchestrationV2Run,
    now: DateTime.Utc,
    name: string,
    cap: "live" | "message" = "message",
    kind: "user_input" | "command" = "user_input",
  ) =>
    makeRuntimeRequestEvent(
      childThreadId,
      now,
      {
        id: rrid(`request:${name}`),
        nodeId: run.rootNodeId!,
        kind,
        responseCapability:
          cap === "live"
            ? { type: "live", providerSessionId: ProviderSessionId.make("session:question") }
            : { type: "message" },
      },
      run.id,
    );

  it.effect("wakes the parent once when its delegated task asks a question", () =>
    Effect.gen(function* () {
      const { projections, eventSink, now } = yield* testEnv();
      const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      const { parentThreadId, parentRun, task, childRun } = yield* seedDelegatedTask(
        "question",
        "Research the sources",
      );
      const reqEv = (
        name: string,
        cap: "live" | "message" = "message",
        kind: "user_input" | "command" = "user_input",
        run = childRun,
      ) => makeQuestion(task.childThreadId!, run, now, name, cap, kind);
      const parentWakes = Effect.map(getProj(parentThreadId), ({ messages }) =>
        messages.filter((m) => m.notification !== undefined),
      );
      const parentMsgs = Effect.map(
        projections.getThreadRecords(parentThreadId, ["messages"]),
        (r) => r.messages,
      );
      const [question, asyncQuestion, answered, approval] = [
        reqEv("question", "live"),
        reqEv("async-question"),
        reqEv("answered", "live"),
        reqEv("approval", "message", "command"),
      ];
      yield* writeEv(question, asyncQuestion, answered, approval);

      yield* reactor.handle(question);
      assert.isEmpty(yield* parentWakes);
      yield* reactor.handle(asyncQuestion);
      assert.lengthOf(yield* parentWakes, 1);
      yield* reactor.handle(asyncQuestion);
      yield* reactor.handle(answered);
      yield* writeEv({
        ...answered,
        id: eid(nextTag("res")),
        payload: { ...answered.payload, status: "resolved", resolvedAt: now },
      });
      yield* reactor.handle(answered);
      yield* reactor.handle(approval);

      const wakes = yield* parentWakes;
      assert.include(wakes[0]?.text, "asked a question and is still working");
      assert.deepEqual(
        wakes.map((m) => m.notification),
        [
          {
            source: {
              kind: "delegated_task",
              taskIds: [task.id],
              childThreadId: task.childThreadId!,
            },
            outcome: "updated",
            summary: 'Delegated task "Research the sources" has a question',
          },
        ],
      );

      const wakeRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (r) => r.userMessageId === wakes[0]!.id,
      )!;
      assert.equal(wakeRun.status, "queued");
      yield* writeAndHandle({
        ...asyncQuestion,
        id: eid(nextTag("res")),
        payload: { ...asyncQuestion.payload, status: "resolved" as const, resolvedAt: now },
      });
      assert.equal(
        (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
          (r) => r.id === wakeRun.id,
        )?.status,
        "cancelled",
      );
      const parentCompleted = makeRunEvent(
        "run.updated",
        { ...parentRun, status: "completed", completedAt: now },
        now,
      );
      for (const status of [
        "preparing",
        "starting",
        "running",
        "queued",
        "cancelled",
        "rolled_back",
        "interrupted",
      ] as const) {
        yield* reactor.handle({ ...parentCompleted, payload: { ...parentRun, status } });
      }
      assert.lengthOf(yield* parentMsgs, 2);
      yield* writeEv(parentCompleted);
      for (const state of ["disposed", "pending"] as const) {
        yield* writeEv({
          id: eid(nextTag("sub")),
          type: "subagent.updated",
          threadId: parentThreadId,
          occurredAt: now,
          // The child's question can reach the store before the task leaves idle.
          payload: {
            ...task,
            status: "idle",
            completionDelivery: { state, observedByRunId: null },
          },
        });
        yield* reactor.handle(parentCompleted);
        if (state === "disposed") assert.lengthOf(yield* parentMsgs, 2);
      }
      yield* reactor.handle(parentCompleted);
      const caughtUp = yield* parentWakes;
      assert.lengthOf(caughtUp, 2);
      assert.lengthOf(
        caughtUp.filter((m) => m.text.includes(`requestId ${question.payload.id}.`)),
        1,
      );
      assert.include(caughtUp[1]?.text, "is blocked on a question");
      assert.isFalse(caughtUp.some((m) => m.text.includes(`requestId ${answered.payload.id}.`)));
      yield* reactor.handle(question);
      assert.lengthOf(yield* parentWakes, 2);

      yield* writeAndHandle(reqEv("terminal-question", "live"));
      assert.lengthOf(yield* parentWakes, 3);

      yield* writeEv(
        makeRunEvent("run.updated", { ...parentRun, status: "running", completedAt: null }, now),
      );
      yield* dispatch({
        type: "delegated_task.wake-policy",
        parentThreadId,
        taskId: task.id,
        completionWake: "always",
      });
      yield* writeAndHandle(reqEv("upgraded-question", "live"));
      assert.lengthOf(yield* parentWakes, 4);

      const waitDelivered = reqEv("wait-delivered", "live");
      const waitDeliveredDone = { ...parentCompleted, id: eid(nextTag("done")) };
      yield* writeEv(waitDelivered, waitDeliveredDone);
      yield* reactor.handle(waitDeliveredDone);
      assert.isFalse(
        (yield* parentWakes).some((m) => m.text.includes(`requestId ${waitDelivered.payload.id}.`)),
      );

      yield* eventSink.write({
        commandId: cid("command:runtime-reconcile:question-followup"),
        events: [
          makeRunEvent("run.updated", { ...childRun, status: "completed", completedAt: now }, now),
          {
            id: eid(nextTag("sub")),
            type: "subagent.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: {
              ...task,
              status: "completed",
              result: "Sources researched.",
              completedAt: now,
            },
          },
        ],
      });
      yield* dispatchMessage(task.childThreadId!, "question-followup", {
        text: "Check the sources again",
      });
      const followup = (yield* projections.getThreadRecords(task.childThreadId!, [
        "runs",
      ])).runs.find((r) => r.userMessageId === "message:question-followup")!;
      assert.isDefined(followup.delegatedTaskId);
      assert.notEqual(followup.delegatedTaskId, task.id);
      const followupQuestion = reqEv("followup-question", "live", "user_input", followup);
      yield* writeAndHandle(followupQuestion);
      const followupWake = (yield* parentMsgs).find((m) =>
        m.text.includes(`requestId ${followupQuestion.payload.id}`),
      )!;
      assert.deepEqual(followupWake.notification?.source, {
        kind: "delegated_task",
        taskIds: [followup.delegatedTaskId],
        childThreadId: task.childThreadId!,
      });
    }),
  );

  it.effect("drops a stale question wake when the task completes and keeps a follow-up wake", () =>
    Effect.gen(function* () {
      const { projections, eventSink, now } = yield* testEnv();
      const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      const { parentThreadId, parentRun, task, childRun } = yield* seedDelegatedTask(
        "stale-question",
        "Capture the proof",
      );
      yield* writeAndHandle(makeQuestion(task.childThreadId!, childRun, now, "stale-question"));
      const wake = (yield* projections.getThreadRecords(parentThreadId, [
        "messages",
      ])).messages.find((m) => m.notification !== undefined)!;
      const runStatus = (userMessageId: string) =>
        Effect.map(
          projections.getThreadRecords(parentThreadId, ["runs"]),
          ({ runs }) => runs.find((r) => r.userMessageId === userMessageId)?.status,
        );
      assert.equal(yield* runStatus(wake.id), "queued");

      // The child finishes without ever resolving its message-capability question.
      const childCompleted = makeRunEvent(
        "run.updated",
        { ...childRun, status: "completed", completedAt: now },
        now,
      );
      const taskCompleted = {
        id: eid(nextTag("sub")),
        type: "subagent.updated" as const,
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...task,
          status: "completed" as const,
          result: "Proof captured.",
          completedAt: now,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* eventSink.write({
        commandId: cid("command:runtime-reconcile:stale-question"),
        events: [childCompleted, taskCompleted],
      });
      yield* reactor.handle(childCompleted);
      yield* reactor.handle(taskCompleted);
      assert.equal(yield* runStatus(wake.id), "cancelled");

      yield* dispatchMessage(task.childThreadId!, "stale-question-followup", {
        text: "Capture another proof",
      });
      const followup = (yield* projections.getThreadRecords(task.childThreadId!, [
        "runs",
      ])).runs.find((r) => r.userMessageId === "message:stale-question-followup")!;
      const followupQuestion = makeQuestion(
        task.childThreadId!,
        followup,
        now,
        "stale-question-followup",
      );
      yield* writeAndHandle(followupQuestion);
      const followupMsgId = `message:delegated-task-question:${parentThreadId}:${followupQuestion.payload.id}`;
      assert.equal(yield* runStatus(followupMsgId), "queued");
      yield* reactor.handle(taskCompleted);
      assert.equal(yield* runStatus(followupMsgId), "queued");
      yield* applyEv(
        makeRunEvent("run.updated", { ...parentRun, status: "completed", completedAt: now }, now),
      );
      yield* dispatch({ type: "queue.resume", threadId: parentThreadId });
      assert.equal(yield* runStatus(followupMsgId), "starting");
    }),
  );
});

it.effect("a message waits for the worktree a launch is still preparing", () =>
  Effect.gen(function* () {
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const { threadId } = yield* createThread("send-before-bind", {
      createdBy: "agent",
      creationSource: "mcp",
    });
    const release = yield* tracker.holdWorkspace(threadId);
    const sent = yield* dispatchMessage(threadId, "send-before-bind", {
      text: "Run pwd",
      createdBy: "agent",
      creationSource: "mcp",
    }).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.deepEqual((yield* getProj(threadId)).runs, []);

    yield* dispatch({
      type: "thread.metadata.update",
      threadId,
      worktreePath: "/repo-worktrees/t3-send-before-bind",
    });
    yield* release;
    yield* Fiber.join(sent);

    const projection = yield* getProj(threadId);
    assert.equal(projection.thread.worktreePath, "/repo-worktrees/t3-send-before-bind");
    assert.lengthOf(projection.runs, 1);
  }).pipe(Effect.provide(Layer.mergeAll(layerTest, WorktreeSetupTracker.layer))),
);

it.effect(
  "checks steering once per running attempt and tolerates nested subagents without projections",
  () => {
    const warnings: Array<unknown> = [];
    const quiescence = Quiescence.makeController();
    const markerThreadId = tid("thread:no-projection-marker");
    const endThreadId = tid("thread:after-usage");
    const endRead = Deferred.makeUnsafe<void>();
    let markerReads = 0;
    const layer = makeTestLayer({
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: (threadId, fields, filter) =>
          store.getThreadRecords(threadId, fields, filter).pipe(
            Effect.ensuring(
              threadId === endThreadId
                ? Deferred.succeed(endRead, undefined)
                : Effect.sync(() => {
                    if (threadId === markerThreadId) markerReads++;
                  }),
            ),
          ),
      }),
    }).pipe(
      Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)),
      Layer.provideMerge(
        Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(message);
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    );
    return Effect.gen(function* () {
      const { now } = yield* testEnv();
      yield* createThread("no-projection-marker", { threadId: markerThreadId });
      const runningTurn = (threadId: ThreadId, name: string) =>
        makeProviderTurnEvent(threadId, now, {
          id: pturnId(`provider-turn:no-projection:${name}`),
          providerThreadId: ptid(`provider-thread:no-projection:${name}`),
          nodeId: nid(`node:no-projection:${name}`),
          runAttemptId: raid(`attempt:no-projection:${name}`),
          nativeTurnRef: nativeRef(`native:${name}`),
        });
      // Provider-run subagents started by another subagent get no thread projection.
      yield* writeEv(runningTurn(tid("thread:subagent:nested"), "nested"));
      // A running turn checks for parked messages once. Repeated usage does not
      // need another queue read, but a different attempt on the same thread does.
      const marker = runningTurn(markerThreadId, "marker");
      yield* writeEv(
        {
          id: eid("event:no-projection:run"),
          type: "run.created",
          threadId: markerThreadId,
          occurredAt: now,
          payload: {
            id: rid("run:marker"),
            threadId: markerThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: marker.payload.providerThreadId,
            userMessageId: mid("message:marker"),
            rootNodeId: marker.payload.nodeId,
            activeAttemptId: marker.payload.runAttemptId,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        marker,
        {
          ...marker,
          id: eid("event:usage"),
          payload: {
            ...marker.payload,
            tokenUsage: { usedTokens: 123, maxTokens: 1000, updatedAt: DateTime.formatIso(now) },
          },
        },
        runningTurn(markerThreadId, "replacement"),
        runningTurn(endThreadId, "end"),
      );
      yield* Deferred.await(endRead);
      yield* quiescence.awaitIdle;
      assert.equal(markerReads, 2);
      assert.deepEqual(warnings, []);
    }).pipe(Effect.provide(layer));
  },
);
