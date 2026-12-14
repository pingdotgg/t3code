import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  TurnItemId,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
import * as Stream from "effect/Stream";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { limitSwitchCommand } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      ProviderRegistry.layerEmpty,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(
        UsageLimitRecoveryWorker.layer.pipe(
          Layer.updateService(ProviderRegistry.ProviderRegistry, (registry) => ({
            ...registry,
            streamChanges: Stream.fromQueue(providerChanges),
          })),
        ),
      );

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
      yield* Queue.offer(providerChanges, []);
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.take(queries), 100_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claude_work"),
    createdBy: "user",
    projectId: ProjectId.make("project:limited"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claude_work"),
      model: "claude-opus-5-5",
    },
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
          // runs, so an event committed in between would be missed and the join would hang.
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:task-cancel-limit"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          const delegation = {
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review the change",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          } as const;
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const hitLimit = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* TestClock.adjust("59 seconds");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* Fiber.join(start);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(turns, 2);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});

describe("limitSwitchCommand", () => {
  const claude = (id: string, usedPercent: number): ServerProvider => ({
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-19T11:00:00.000Z",
    models: [{ slug: "claude-opus-5-5", name: "Opus 5.5", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-10-19T11:00:00.000Z",
      windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent }],
    },
  });
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    fallbackToAvailableAccounts: true,
    providerInstances: {
      [ProviderInstanceId.make("claude_work")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
      },
      [ProviderInstanceId.make("claude_personal")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
      },
    },
  };
  // The work account's bars are stale: the turn that just failed is the proof it is spent.
  const providers = [claude("claude_work", 40), claude("claude_personal", 20)];
  const input = { providers, settings, nowMs, excludedInstances: new Set<ProviderInstanceId>() };
  const justLimited = failedThread(60_000, -HOUR_MS);

  it("does not change an agent thread's model after a limit", () => {
    const other = { ...providers[1]!, models: [{ ...providers[1]!.models[0]!, slug: "sonnet" }] };
    assert.isNull(
      limitSwitchCommand(
        { ...justLimited, createdBy: "agent" },
        { ...input, providers: [providers[0]!, other] },
      ),
    );
  });

  it("continues the same model on another account with usage left", () => {
    assert.deepInclude(limitSwitchCommand(justLimited, input), {
      type: "message.dispatch",
      manualContinuationOfRunId: RunId.make("run:limited"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claude_personal"),
        model: "claude-opus-5-5",
      },
    });
  });

  it.each([
    ["the setting is off", justLimited, { ...input, settings: DEFAULT_SERVER_SETTINGS }],
    ["the limit was hit long ago", failedThread(HOUR_MS, -HOUR_MS), input],
    [
      "the other account hit its own limit here and has not reset",
      justLimited,
      {
        ...input,
        excludedInstances: new Set([ProviderInstanceId.make("claude_personal")]),
      },
    ],
  ])("waits when %s", (_name, thread, options) => {
    assert.isNull(limitSwitchCommand(thread, options));
  });
});

it.effect.each(["expiry", "early reset", "successful run"])(
  "limits switches to one per account per sweep and releases the failed account on %s",
  (recovery) =>
    Effect.gen(function* () {
      const start = Date.parse("2026-10-19T12:00:00.000Z");
      yield* TestClock.setTime(start);
      const dispatched = yield* Queue.unbounded<string>();
      const queried = yield* Queue.unbounded<number>();
      const first = failedThread(60_000, -30_000);
      const second = {
        ...failedThread(60_000, 1),
        id: ThreadId.make("thread:second"),
        latestRunId: RunId.make("run:second"),
        modelSelection: {
          ...first.modelSelection,
          instanceId: ProviderInstanceId.make("claude_personal"),
        },
      };
      const provider = (id: string): ServerProvider => ({
        instanceId: ProviderInstanceId.make(id),
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-10-19T12:00:00.000Z",
        models: [{ slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: "2026-10-19T12:00:00.000Z",
          windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 20 }],
        },
      });
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "account-recovery" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      );
      const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.updateService(ProjectionStore.ProjectionStoreV2, (store) => ({
          ...store,
          getLimitRecoveryCandidates: () =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) =>
                Queue.offer(queried, now).pipe(
                  Effect.as([
                    ...(now === start
                      ? [{ ...first, id: ThreadId.make("thread:simultaneous") }]
                      : []),
                    now === start
                      ? first
                      : now < start + 35_000
                        ? second
                        : {
                            ...first,
                            id: ThreadId.make("thread:third"),
                            latestRunId: RunId.make("run:third"),
                          },
                  ]),
                ),
              ),
            ),
          getLimitRecoveryWakeAt: () => Effect.succeed(null),
        })),
        Layer.updateService(ThreadManagement.ThreadManagementService, (threads) => ({
          ...threads,
          dispatch: (command) =>
            command.type === "message.dispatch"
              ? Queue.offer(dispatched, command.threadId).pipe(Effect.as({} as never))
              : Effect.die("Expected an account-switch message dispatch"),
        })),
        Layer.updateService(ProviderRegistry.ProviderRegistry, (registry) => ({
          ...registry,
          getProviders: Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              const work = provider("claude_work");
              const reset = now >= start + 10_000;
              return [
                recovery === "early reset"
                  ? {
                      ...work,
                      usageLimits: {
                        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
                        windows: [
                          {
                            id: "five_hour",
                            kind: "session" as const,
                            label: "Session",
                            usedPercent: reset ? 0 : 100,
                            resetsAt: first.usageLimitResetAt!,
                          },
                        ],
                      },
                    }
                  : work,
                provider("claude_personal"),
              ];
            }),
          ),
          streamChanges: Stream.fromQueue(providerChanges),
        })),
        Layer.provideMerge(
          Layer.mergeAll(
            baseRuntime,
            Scheduler.layer,
            ProviderRegistry.layerEmpty,
            ServerSettings.layerTest({
              providerInstances: Object.fromEntries(
                ["claude_work", "claude_personal"].map((id) => [
                  id,
                  { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
                ]),
              ),
              fallbackToAvailableAccounts: true,
              autoResumeLimitedThreads: false,
              snoozeLimitedThreads: false,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        assert.equal(yield* Queue.take(dispatched), "thread:simultaneous");
        assert.equal(yield* Queue.take(queried), start);
        yield* TestClock.adjust("10 seconds");
        assert.deepEqual(yield* Queue.takeAll(queried), [start + 5_000]);
        assert.equal(yield* Queue.size(dispatched), 0);
        if (recovery !== "expiry") {
          if (recovery === "early reset") {
            yield* Queue.offer(providerChanges, []);
          } else {
            const at = yield* DateTime.now;
            const sink = yield* EventSink.EventSinkV2;
            const id = ThreadId.make("thread:successful");
            yield* sink.write({
              events: [
                threadCreatedEvent("success:thread", makeThread(id, at), at),
                runEvent(
                  "success:run",
                  "run.updated",
                  makeRun(id, RunId.make("run:successful"), at, {
                    providerInstanceId: first.modelSelection.instanceId,
                    modelSelection: first.modelSelection,
                  }),
                  at,
                ),
              ],
            });
          }
          yield* TestClock.adjust("5 seconds");
          assert.deepEqual(yield* Queue.takeAll(dispatched), [second.id]);
          return;
        }
        yield* TestClock.adjust("20 seconds");
        assert.deepEqual(yield* Queue.takeAll(dispatched), [second.id]);
        assert.deepEqual(yield* Queue.takeAll(queried), [start + 30_000]);
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* Queue.takeAll(queried), [start + 35_000]);
        assert.equal(yield* Queue.size(dispatched), 0);
      }).pipe(Effect.provide(layer));
    }),
);
