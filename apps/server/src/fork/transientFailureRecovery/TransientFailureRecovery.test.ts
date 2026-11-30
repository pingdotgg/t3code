import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderTurnStartServiceTestkit from "../../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import {
  MAX_FAILURE_AGE_MS,
  TRANSIENT_RETRY_PREFIX,
  transientFailureRecoveryDecision,
} from "./TransientFailureRecovery.ts";
import * as TransientFailureRecoveryWorker from "./TransientFailureRecoveryWorker.ts";

const startMs = Date.parse("2026-11-30T00:00:00.000Z");
const at = (seconds: number) => DateTime.makeUnsafe(startMs + seconds * 1_000);
const threadId = ThreadId.make("thread:transient");
const runId = (ordinal: number) => RunId.make(`run:${threadId}:${ordinal}`);
const nodeId = (ordinal: number) => NodeId.make(`node:${threadId}:${ordinal}`);
const retryId = (ordinal: number) =>
  CommandId.make(`${TRANSIENT_RETRY_PREFIX}${threadId}:${runId(ordinal)}`);

const threadCreated = (
  instance = "codex",
): Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }> => {
  const instanceId = ProviderInstanceId.make(instance);
  return {
    id: EventId.make("event:thread"),
    type: "thread.created",
    threadId,
    occurredAt: at(0),
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:transient"),
      title: "transient",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "model" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: at(0),
      updatedAt: at(0),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  };
};

const run = (
  ordinal: number,
  status: OrchestrationV2Run["status"],
  second: number,
  userMessageId: string = `message:${ordinal}`,
): OrchestrationV2Run => ({
  id: runId(ordinal),
  threadId,
  ordinal,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
  providerThreadId: null,
  userMessageId: MessageId.make(userMessageId),
  rootNodeId: nodeId(ordinal),
  activeAttemptId: null,
  status,
  requestedAt: at(second),
  startedAt: at(second),
  completedAt: ["completed", "failed", "interrupted", "cancelled"].includes(status)
    ? at(second)
    : null,
  checkpointId: null,
  contextHandoffId: null,
});

const itemBase = (ordinal: number, second: number, suffix: string) => ({
  id: TurnItemId.make(`item:${ordinal}:${suffix}`),
  threadId,
  runId: runId(ordinal),
  nodeId: nodeId(ordinal),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: ordinal * 100 + 1,
  title: null,
  startedAt: at(second),
  completedAt: at(second),
  updatedAt: at(second),
});

const providerError = (
  retryable: boolean | null,
  failureClass: "provider_error" | "transport_error" = "provider_error",
): OrchestrationV2ProviderFailure => ({
  class: failureClass,
  message: "Overloaded.",
  code: null,
  retryable,
});

const errorItem = (
  ordinal: number,
  second: number,
  failure: OrchestrationV2ProviderFailure = providerError(true),
): OrchestrationV2TurnItem => ({
  ...itemBase(ordinal, second, "error"),
  type: "error",
  status: "failed",
  failure,
});

const projectionOf = (input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly thread?: Partial<OrchestrationV2ThreadProjection["thread"]>;
  readonly runtimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
}): OrchestrationV2ThreadProjection => {
  const base = ProjectionStore.emptyProjection(threadCreated());
  return {
    ...base,
    thread: { ...base.thread, ...input.thread },
    runs: input.runs,
    turnItems: input.turnItems ?? [],
    runtimeRequests: input.runtimeRequests ?? [],
    messages: input.messages ?? [],
  };
};

/** One failed run at 0s with a retryable provider error on its root node. */
const failed = (overrides: Parameters<typeof projectionOf>[0] | object = {}) =>
  projectionOf({ runs: [run(1, "failed", 0)], turnItems: [errorItem(1, 0)], ...overrides });

const decide = (projection: OrchestrationV2ThreadProjection, second: number) =>
  transientFailureRecoveryDecision(projection, startMs + second * 1_000);

describe("transientFailureRecoveryDecision", () => {
  it("waits 10s after a retryable provider error, then sends a deterministic retry", () => {
    assert.deepStrictEqual(decide(failed(), 5), { kind: "wait", dueAtMs: startMs + 10_000 });
    const decision = decide(failed(), 10);
    assert.deepStrictEqual(decision, {
      kind: "dispatch",
      command: {
        type: "message.dispatch",
        commandId: retryId(1),
        messageId: retryId(1),
        threadId,
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      },
    } as never);
    assert.deepStrictEqual(decide(failed(), 11), decision, "the same failed run, the same ids");
  });

  it("waits 30s after a failed first retry, and stops after the second", () => {
    const retry1 = projectionOf({
      runs: [run(1, "failed", 0), run(2, "failed", 20, retryId(1))],
      turnItems: [errorItem(1, 0), errorItem(2, 20)],
    });
    assert.deepStrictEqual(decide(retry1, 49), { kind: "wait", dueAtMs: startMs + 50_000 });
    const second = decide(retry1, 50);
    assert.strictEqual(second.kind === "dispatch" && second.command.commandId, retryId(2));
    const retry2 = projectionOf({
      runs: [...retry1.runs, run(3, "failed", 60, retryId(2))],
      turnItems: [...retry1.turnItems, errorItem(3, 60)],
    });
    assert.deepStrictEqual(decide(retry2, 200), { kind: "skip" });
  });

  it("counts only consecutive retries, so a later user turn starts over", () => {
    const projection = projectionOf({
      runs: [
        run(1, "failed", 0),
        run(2, "failed", 20, retryId(1)),
        run(3, "failed", 60, retryId(2)),
        run(4, "failed", 100),
      ],
      turnItems: [errorItem(4, 100)],
    });
    assert.deepStrictEqual(decide(projection, 105), { kind: "wait", dueAtMs: startMs + 110_000 });
  });

  it("does not let a cancelled unstarted run reset the retry count", () => {
    const projection = projectionOf({
      runs: [
        run(1, "failed", 0),
        run(2, "failed", 20, retryId(1)),
        { ...run(3, "cancelled", 30), startedAt: null },
        run(4, "failed", 60, retryId(2)),
      ],
      turnItems: [errorItem(4, 60)],
    });
    assert.deepStrictEqual(decide(projection, 200), { kind: "skip" });
  });

  it("retries a retryable transport error", () => {
    const projection = failed({
      turnItems: [errorItem(1, 0, providerError(true, "transport_error"))],
    });
    const decision = decide(projection, 10);
    assert.strictEqual(decision.kind === "dispatch" && decision.command.commandId, retryId(1));
  });

  it("skips failures that are not retryable provider or transport errors", () => {
    for (const failure of [
      providerError(false),
      providerError(null),
      providerError(false, "transport_error"),
      providerError(null, "transport_error"),
      { ...providerError(true), class: "usage_limit" as const },
    ]) {
      assert.deepStrictEqual(
        decide(failed({ turnItems: [errorItem(1, 0, failure)] }), 60),
        { kind: "skip" },
        failure.class,
      );
    }
    assert.deepStrictEqual(decide(failed({ turnItems: [] }), 60), { kind: "skip" });
    const offRoot = { ...errorItem(1, 0), nodeId: NodeId.make("node:child") };
    assert.deepStrictEqual(decide(failed({ turnItems: [offRoot] }), 60), { kind: "skip" });
  });

  it("skips deleted, archived, settled, subagent, delegated and workflow threads", () => {
    const environmentId = EnvironmentId.make("environment:transient");
    const parentThreadId = ThreadId.make("thread:parent");
    for (const thread of [
      { deletedAt: at(1) },
      { archivedAt: at(1) },
      { settledOverride: "settled" as const },
      {
        lineage: {
          parentThreadId,
          relationshipToParent: "subagent" as const,
          rootThreadId: parentThreadId,
        },
      },
      { delegatedFrom: { environmentId, threadId: parentThreadId, title: "p" } },
      { workflowRun: { environmentId, runId: "workflow-run", workflow: "build", step: "fix" } },
    ]) {
      assert.deepStrictEqual(
        decide(failed({ thread }), 60),
        { kind: "skip" },
        Object.keys(thread)[0],
      );
    }
  });

  it("waits out a snooze that ends within 5 minutes of the failure, and skips a longer one", () => {
    const snoozed = (second: number) => failed({ thread: { snoozedUntil: at(second) } });
    assert.deepStrictEqual(decide(snoozed(60), 5), { kind: "wait", dueAtMs: startMs + 60_000 });
    assert.deepStrictEqual(decide(snoozed(5), 2), { kind: "wait", dueAtMs: startMs + 10_000 });
    assert.deepStrictEqual(decide(snoozed(300), 30), { kind: "wait", dueAtMs: startMs + 300_000 });
    assert.strictEqual(
      decide(snoozed(60), 60).kind,
      "dispatch",
      "an ended snooze no longer holds it",
    );
    assert.deepStrictEqual(decide(snoozed(301), 30), { kind: "skip" });
  });

  it("skips a busy thread, a pending request, a stopped run and a failed idle compaction", () => {
    for (const status of ["queued", "running", "starting", "waiting", "preparing"] as const) {
      const busy = failed({ runs: [run(1, "failed", 0), run(2, status, 5)] });
      assert.deepStrictEqual(decide(busy, 60), { kind: "skip" }, status);
    }
    const asking = failed({
      runtimeRequests: [
        {
          id: RuntimeRequestId.make("request"),
          nodeId: nodeId(1),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: at(0),
          resolvedAt: null,
        },
      ],
    });
    assert.deepStrictEqual(decide(asking, 60), { kind: "skip" });
    const stopped = failed({
      turnItems: [
        errorItem(1, 0),
        {
          ...itemBase(1, 0, "stop"),
          type: "run_interrupt_request",
          status: "completed",
          message: "Stopped by user",
        },
      ],
    });
    assert.deepStrictEqual(decide(stopped, 60), { kind: "skip" });
    const compaction = failed({
      messages: [
        {
          id: MessageId.make("message:1"),
          role: "user",
          text: "/compact",
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
        } as unknown as OrchestrationV2ConversationMessage,
      ],
    });
    assert.deepStrictEqual(decide(compaction, 60), { kind: "skip" });
  });

  it("retries past follow-ups the failure held, but not past a waiting queue", () => {
    const held = { ...run(2, "queued", 5), startedAt: null, completedAt: null, queueHeld: true };
    const decision = decide(failed({ runs: [run(1, "failed", 0), held] }), 10);
    assert.strictEqual(decision.kind === "dispatch" && decision.command.commandId, retryId(1));
    for (const queueHeld of [false, undefined]) {
      const waiting = failed({ runs: [run(1, "failed", 0), { ...held, queueHeld }] });
      assert.deepStrictEqual(decide(waiting, 10), { kind: "skip" }, String(queueHeld));
    }
    const heldBetweenRetries = projectionOf({
      runs: [
        run(1, "failed", 0),
        run(2, "failed", 20, retryId(1)),
        { ...held, ordinal: 3, id: runId(3) },
        run(4, "failed", 60, retryId(2)),
      ],
      turnItems: [errorItem(4, 60)],
    });
    assert.deepStrictEqual(decide(heldBetweenRetries, 200), { kind: "skip" }, "still two retries");
  });

  it("skips a failed scheduled fresh session, which runs on its own provider thread", () => {
    const prompt = (scheduledTaskId?: string) =>
      ({
        ...itemBase(1, 0, "prompt"),
        ordinal: 100,
        type: "user_message",
        status: "completed",
        messageId: MessageId.make("message:1"),
        ...(scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: ScheduledTaskId.make(scheduledTaskId) }),
        createdBy: "agent",
        creationSource: "server",
        freshContext: true,
        text: "Run the task",
        attachments: [],
      }) as unknown as OrchestrationV2TurnItem;
    const fresh = (scheduledTaskId?: string) =>
      failed({
        runs: [{ ...run(1, "failed", 0), freshContext: true }],
        turnItems: [prompt(scheduledTaskId), errorItem(1, 0)],
      });
    assert.deepStrictEqual(decide(fresh("task:nightly"), 10), { kind: "skip" });
    assert.strictEqual(decide(fresh(), 10).kind, "dispatch", "a cleared context is still retried");
  });

  it("skips a thread switched to another provider since the failure", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    for (const thread of [
      { providerInstanceId: claude },
      { modelSelection: { instanceId: claude, model: "model" } },
    ]) {
      assert.deepStrictEqual(
        decide(failed({ thread }), 60),
        { kind: "skip" },
        Object.keys(thread)[0],
      );
    }
  });

  it("skips failures older than 5 minutes and waits out a failure stamped in the future", () => {
    assert.strictEqual(decide(failed(), MAX_FAILURE_AGE_MS / 1_000).kind, "dispatch");
    assert.deepStrictEqual(decide(failed(), MAX_FAILURE_AGE_MS / 1_000 + 1), { kind: "skip" });
    assert.deepStrictEqual(decide(failed(), -30), { kind: "wait", dueAtMs: startMs + 10_000 });
  });

  it("retries on every provider, after runs that used tools", () => {
    for (const instance of ["antigravity", "claudeAgent", "codex"]) {
      const base = failed();
      const instanceId = ProviderInstanceId.make(instance);
      const onInstance = (ran: OrchestrationV2Run) => ({
        ...ran,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "model" },
      });
      const projection = {
        ...base,
        thread: ProjectionStore.emptyProjection(threadCreated(instance)).thread,
        runs: [onInstance(run(1, "completed", -60)), onInstance(run(2, "failed", 0))],
        turnItems: [
          {
            ...itemBase(1, -60, "tool"),
            type: "command_execution",
            status: "completed",
            input: "ls",
            output: "file",
          },
          errorItem(2, 0),
        ] satisfies ReadonlyArray<OrchestrationV2TurnItem>,
      };
      const decision = decide(projection, 10);
      assert.strictEqual(
        decision.kind === "dispatch" && decision.command.commandId,
        retryId(2),
        instance,
      );
    }
  });
});

/** Runs the worker on an in-memory store; the first `failedDispatches` dispatches fail. */
const withWorker = <A>(
  failedDispatches: number,
  body: (worker: {
    readonly dispatched: Queue.Queue<string>;
    readonly fail: (ordinal: number, second: number, userMessageId?: string) => Effect.Effect<void>;
  }) => Effect.Effect<A>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startMs);
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const dispatched = yield* Queue.unbounded<string>();
    let eventIndex = 0;
    let failuresLeft = failedDispatches;
    const layerDatabase = ProjectionStore.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
    );
    return yield* Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id">) =>
        Effect.gen(function* () {
          const stored = {
            ...event,
            id: EventId.make(`event:${eventIndex++}`),
          } as OrchestrationV2DomainEvent;
          yield* store.apply(stored);
          yield* Queue.offer(events, stored);
        }).pipe(Effect.orDie);
      const runEvent = (
        type: "run.created" | "run.updated",
        payload: OrchestrationV2Run,
      ): Omit<OrchestrationV2DomainEvent, "id"> => ({
        type,
        threadId,
        occurredAt: payload.completedAt ?? payload.requestedAt,
        payload,
      });
      const fail = (ordinal: number, second: number, userMessageId?: string) =>
        Effect.gen(function* () {
          yield* apply(runEvent("run.updated", run(ordinal, "failed", second, userMessageId)));
          yield* apply({
            type: "turn-item.updated",
            threadId,
            occurredAt: at(second),
            payload: errorItem(ordinal, second),
          } as Omit<OrchestrationV2DomainEvent, "id">);
        });
      const { id: _id, ...created } = threadCreated();
      yield* apply(created);
      yield* apply(runEvent("run.created", run(1, "running", 0)));
      yield* fail(1, 0);
      let nextOrdinal = 2;
      return yield* body({ dispatched, fail }).pipe(
        Effect.provide(
          TransientFailureRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Scheduler.layer,
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  // The retry's run makes the thread busy, as the real dispatch does.
                  dispatch: (command) =>
                    command.type !== "message.dispatch"
                      ? Effect.die("The sweep sends only messages.")
                      : Effect.gen(function* () {
                          yield* Queue.offer(dispatched, command.commandId);
                          if (failuresLeft > 0) {
                            failuresLeft--;
                            return yield* Effect.die("dispatch failed");
                          }
                          const second =
                            (DateTime.toEpochMillis(yield* DateTime.now) - startMs) / 1_000;
                          yield* apply(
                            runEvent(
                              "run.created",
                              run(nextOrdinal++, "running", second, command.messageId),
                            ),
                          );
                          return { sequence: 0, storedEvents: [] };
                        }),
                }),
                Layer.mock(Orchestrator.OrchestratorV2)({
                  streamDomainEvents: Stream.fromQueue(events),
                }),
                Layer.mock(ServerSettings.ServerSettingsService)({
                  getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
                  streamChanges: Stream.never,
                }),
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

it.effect("the worker retries after 10s and 30s, then stops", () =>
  withWorker(0, ({ dispatched, fail }) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(yield* Queue.size(dispatched), 0, "no retry before 10s");
      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(yield* Queue.clear(dispatched), [retryId(1)]);
      yield* fail(2, 10, retryId(1));
      yield* TestClock.adjust("25 seconds");
      assert.strictEqual(yield* Queue.size(dispatched), 0, "no retry before 30s");
      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(yield* Queue.clear(dispatched), [retryId(2)]);
      yield* fail(3, 40, retryId(2));
      yield* TestClock.adjust("2 minutes");
      assert.deepStrictEqual(yield* Queue.clear(dispatched), [], "no third retry");
    }),
  ),
);

it.effect("the worker tries a failed dispatch again on the next tick", () =>
  withWorker(1, ({ dispatched }) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("10 seconds");
      assert.deepStrictEqual(yield* Queue.clear(dispatched), [retryId(1)], "the failed attempt");
      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(yield* Queue.clear(dispatched), [retryId(1)], "tried again");
    }),
  ),
);

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);
const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-fork-transient-failure-recovery-",
});
const providerInstanceOf = (instance: string): ProviderInstance => {
  const instanceId = ProviderInstanceId.make(instance);
  const driver = ProviderDriverKind.make("codex");
  return {
    instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: `${instance}:test` },
    displayName: instance,
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter: {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("runs here never reach a provider"),
    } as ProviderAdapter.ProviderAdapterV2["Service"],
    textGeneration: {} as ProviderInstance["textGeneration"],
  };
};
const providerInstances = [providerInstanceOf("codex"), providerInstanceOf("claudeAgent")];

const layerOrchestratorTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(
    Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(
    CheckpointStore.layer.pipe(
      Layer.provide(
        VcsDriverRegistry.layer.pipe(
          Layer.provide(VcsProcess.layer),
          Layer.provide(layerServerConfig),
          Layer.provide(layerPlatformTest),
        ),
      ),
    ),
  ),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(ModelManifest.layerTest),
  Layer.provide(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(providerInstances.find((instance) => instance.instanceId === instanceId)),
      listInstances: Effect.succeed(providerInstances),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(layerPlatformTest),
);

it.layer(layerOrchestratorTest)("a transient retry dispatched through the orchestrator", (it) => {
  it.effect("starts a turn only while the failure still calls for it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const projects = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:transient-gate");
      const codex = ProviderInstanceId.make("codex");
      yield* projects.create({
        commandId: CommandId.make("create-project:transient-gate"),
        projectId,
        title: "Transient gate",
        workspaceRoot: "/workspace/transient-gate",
      });
      /**
       * A thread whose run failed with a retryable error, and its retry, now due. With
       * `heldFollowUp`, a follow-up queued behind the run is held, as a provider failure does.
       */
      const failedThread = (name: string, heldFollowUp = false) =>
        Effect.gen(function* () {
          const id = ThreadId.make(`thread:transient-gate:${name}`);
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`create-thread:${id}`),
            threadId: id,
            projectId,
            title: name,
            modelSelection: { instanceId: codex, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`send:${id}`),
            threadId: id,
            messageId: MessageId.make(`message:${id}`),
            text: "Do the work",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const started = (yield* orchestrator.getThreadProjection(id)).runs.at(-1)!;
          if (heldFollowUp)
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`follow-up:${id}`),
              threadId: id,
              messageId: MessageId.make(`follow-up:${id}`),
              text: "Then this",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
          const queued = (yield* orchestrator.getThreadProjection(id)).runs.filter(
            (run) => run.status === "queued",
          );
          assert.strictEqual(queued.length, heldFollowUp ? 1 : 0, name);
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              ...queued.map((run): OrchestrationV2DomainEvent => ({
                id: EventId.make(`event:${run.id}:held`),
                type: "run.updated",
                threadId: id,
                runId: run.id,
                providerInstanceId: codex,
                occurredAt: now,
                payload: { ...run, queueHeld: true },
              })),
              {
                id: EventId.make(`event:${started.id}:failed`),
                type: "run.updated",
                threadId: id,
                runId: started.id,
                providerInstanceId: codex,
                occurredAt: now,
                payload: { ...started, status: "failed", completedAt: now },
              },
              {
                id: EventId.make(`event:${started.id}:error`),
                type: "turn-item.updated",
                threadId: id,
                runId: started.id,
                providerInstanceId: codex,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`item:${started.id}:error`),
                  threadId: id,
                  runId: started.id,
                  nodeId: started.rootNodeId!,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1_000,
                  title: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "error",
                  status: "failed",
                  failure: providerError(true),
                },
              },
            ],
          });
          yield* TestClock.adjust("10 seconds");
          const decision = transientFailureRecoveryDecision(
            yield* orchestrator.getThreadProjection(id),
            DateTime.toEpochMillis(yield* DateTime.now),
          );
          assert.strictEqual(decision.kind, "dispatch", name);
          return { id, retry: decision.kind === "dispatch" ? decision.command : undefined! };
        });
      const retryRuns = (id: ThreadId) =>
        orchestrator
          .getThreadProjection(id)
          .pipe(
            Effect.map((projection) =>
              projection.runs.filter((run) => run.userMessageId.startsWith(TRANSIENT_RETRY_PREFIX)),
            ),
          );

      const due = yield* failedThread("due");
      yield* orchestrator.dispatch(due.retry);
      assert.strictEqual((yield* retryRuns(due.id)).length, 1, "a due retry starts a turn");

      const held = yield* failedThread("held", true);
      yield* orchestrator.dispatch(held.retry);
      const heldRetry = yield* retryRuns(held.id);
      assert.strictEqual(heldRetry.length, 1, "a held follow-up does not block the retry");
      assert.notStrictEqual(heldRetry[0]!.status, "queued", "the retry starts, not queues");

      // A stop recorded after the sweep read the thread, before the retry took the lock.
      const stopped = yield* failedThread("stopped");
      const failedRun = (yield* orchestrator.getThreadProjection(stopped.id)).runs.at(-1)!;
      const stoppedAt = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:${failedRun.id}:stop`),
            type: "turn-item.updated",
            threadId: stopped.id,
            runId: failedRun.id,
            providerInstanceId: codex,
            occurredAt: stoppedAt,
            payload: {
              id: TurnItemId.make(`item:${failedRun.id}:stop`),
              threadId: stopped.id,
              runId: failedRun.id,
              nodeId: failedRun.rootNodeId!,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1_001,
              title: null,
              startedAt: stoppedAt,
              completedAt: stoppedAt,
              updatedAt: stoppedAt,
              type: "run_interrupt_request",
              status: "completed",
              message: "Stopped by user",
            },
          },
        ],
      });
      yield* orchestrator.dispatch(stopped.retry);
      assert.deepStrictEqual(yield* retryRuns(stopped.id), [], "a stop wins over the retry");

      const stale: ReadonlyArray<
        readonly [string, (id: ThreadId, nowMs: number) => OrchestrationV2Command]
      > = [
        [
          "settled",
          (id) => ({
            type: "thread.settle",
            commandId: CommandId.make(`settle:${id}`),
            threadId: id,
          }),
        ],
        [
          "snoozed",
          (id) => ({
            type: "thread.snooze",
            commandId: CommandId.make(`snooze:${id}`),
            threadId: id,
            snoozedUntil: "2100-01-01T00:00:00.000Z",
          }),
        ],
        [
          // The decision waits out this snooze, which still holds the retry back.
          "snoozed briefly",
          (id, nowMs) => ({
            type: "thread.snooze",
            commandId: CommandId.make(`snooze-briefly:${id}`),
            threadId: id,
            snoozedUntil: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 60_000)),
          }),
        ],
        [
          "archived",
          (id) => ({
            type: "thread.archive",
            commandId: CommandId.make(`archive:${id}`),
            threadId: id,
          }),
        ],
        [
          "deleted",
          (id) => ({
            type: "thread.delete",
            commandId: CommandId.make(`delete:${id}`),
            threadId: id,
          }),
        ],
        [
          "switched",
          (id) => ({
            type: "thread.model-selection.set",
            commandId: CommandId.make(`switch:${id}`),
            threadId: id,
            modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "model" },
          }),
        ],
        [
          "answered",
          (id) => ({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`answer:${id}`),
            threadId: id,
            messageId: MessageId.make(`answer:${id}`),
            text: "Try another way",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          }),
        ],
      ];
      for (const [name, change] of stale) {
        const { id, retry } = yield* failedThread(name);
        yield* orchestrator.dispatch(change(id, DateTime.toEpochMillis(yield* DateTime.now)));
        const before = yield* orchestrator.getThreadProjection(id);
        if (name === "snoozed briefly")
          assert.strictEqual(
            transientFailureRecoveryDecision(before, DateTime.toEpochMillis(yield* DateTime.now))
              .kind,
            "wait",
          );
        yield* orchestrator.dispatch(retry);
        const after = yield* orchestrator.getThreadProjection(id);
        assert.deepStrictEqual(yield* retryRuns(id), [], `${name}: no retry turn`);
        assert.strictEqual(after.runs.length, before.runs.length, `${name}: nothing queued`);
        assert.strictEqual(after.thread.settledOverride, before.thread.settledOverride, name);
        assert.deepStrictEqual(after.thread.snoozedUntil, before.thread.snoozedUntil, name);
        assert.deepStrictEqual(after.thread.archivedAt, before.thread.archivedAt, name);
        assert.deepStrictEqual(after.thread.deletedAt, before.thread.deletedAt, name);
      }
    }),
  );
});
