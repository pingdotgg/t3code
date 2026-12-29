import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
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
import * as ThreadManagement from "./ThreadManagementService.ts";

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

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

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
  return { ...candidate, latestRunModel: candidate.modelSelection.model };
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
    providerInstances: Object.fromEntries(
      ["claude_work", "claude_personal"].map((id) => [
        ProviderInstanceId.make(id),
        { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
      ]),
    ),
  };
  // The work account's bars are stale: the turn that just failed is the proof it is spent.
  const providers = [claude("claude_work", 40), claude("claude_personal", 20)];
  const input = { providers, settings, nowMs, excludedInstances: new Set<ProviderInstanceId>() };
  const justLimited = failedThread(60_000, -HOUR_MS);

  it("waits for reset when every same-model account reports exhausted", () => {
    assert.isFalse(
      UsageLimitRecoveryWorker.hasPotentialSameModelAccount(
        justLimited,
        providers.map((provider) => ({
          ...provider,
          usageLimits: {
            checkedAt: provider.checkedAt,
            windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 100 }],
          },
        })),
        nowMs,
      ),
    );
    assert.isTrue(
      UsageLimitRecoveryWorker.hasPotentialSameModelAccount(justLimited, providers, nowMs),
    );
    assert.isTrue(
      UsageLimitRecoveryWorker.hasPotentialSameModelAccount(
        justLimited,
        [providers[0]!, { ...providers[1]!, usageLimits: undefined }],
        nowMs,
      ),
    );
    // An API key never reports usage, so waiting for it would only delay the reset.
    assert.isFalse(
      UsageLimitRecoveryWorker.hasPotentialSameModelAccount(
        justLimited,
        [
          providers[0]!,
          {
            ...providers[1]!,
            usageLimits: {
              checkedAt: providers[1]!.checkedAt,
              windows: [],
              unavailable: { reason: "unsupported" },
            },
          },
        ],
        nowMs,
      ),
    );
  });

  it("continues the same model on another account, never a different model", () => {
    assert.deepInclude(UsageLimitRecoveryWorker.limitSwitchCommand(justLimited, input), {
      type: "message.dispatch",
      createdBy: "agent",
      manualContinuationOfRunId: RunId.make("run:limited"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claude_personal"),
        model: "claude-opus-5-5",
      },
    });
    assert.isNull(UsageLimitRecoveryWorker.limitSwitchCommand(failedThread(60_000, 0), input));
    // A waiting thread moves whenever an account frees up, unless the user cancelled its resume.
    const waiting = (autoResume: boolean) => {
      const thread = failedThread(HOUR_MS, -HOUR_MS);
      return {
        ...thread,
        limitRecovery: {
          runId: thread.latestRunId!,
          resetAt: thread.usageLimitResetAt!,
          autoResume,
        },
      };
    };
    assert.isNotNull(UsageLimitRecoveryWorker.limitSwitchCommand(waiting(true), input));
    assert.isNull(UsageLimitRecoveryWorker.limitSwitchCommand(waiting(false), input));
    // Recovery's own snooze only waits for the reset; one the user set keeps the thread still.
    const snoozedFor = (hours: number) => {
      const thread = waiting(true);
      return {
        ...thread,
        limitRecovery: { ...thread.limitRecovery, snooze: true },
        snoozedUntil: DateTime.makeUnsafe(nowMs + hours * HOUR_MS),
      };
    };
    assert.isNotNull(UsageLimitRecoveryWorker.limitSwitchCommand(snoozedFor(1), input));
    assert.isNull(UsageLimitRecoveryWorker.limitSwitchCommand(snoozedFor(2), input));
    assert.isNull(
      UsageLimitRecoveryWorker.limitSwitchCommand(
        { ...justLimited, limitRecovery: waiting(false).limitRecovery },
        input,
      ),
    );
    assert.isNull(
      UsageLimitRecoveryWorker.limitSwitchCommand(
        { ...justLimited, latestRunModel: "sonnet" },
        input,
      ),
    );

    const model = providers[0]!.models[0]!;
    const opus = { ...model, aliases: ["default"] };
    const sonnet = { ...opus, slug: "sonnet" };
    const viaDefault = {
      ...justLimited,
      modelSelection: { ...justLimited.modelSelection, model: "default" },
      latestRunModel: "default",
    };
    const work = { ...providers[0]!, models: [opus] };
    // Each login resolves "default" independently. Keep the model that ran.
    const cases: ReadonlyArray<
      readonly [typeof justLimited, ServerProvider, ServerProvider["models"], string | null]
    > = [
      [justLimited, providers[0]!, [{ ...model, slug: "sonnet" }], null],
      [justLimited, providers[0]!, [{ ...model, slug: "opus", aliases: [model.slug] }], model.slug],
      [viaDefault, work, [sonnet, model], model.slug],
      [viaDefault, work, [sonnet], null],
      [viaDefault, work, [opus], "default"],
    ];
    for (const [thread, source, models, expected] of cases) {
      const result = UsageLimitRecoveryWorker.limitSwitchCommand(thread, {
        ...input,
        providers: [source, { ...providers[1]!, models }],
      });
      if (expected === null) assert.isNull(result);
      else
        assert.deepInclude(result?.modelSelection, {
          instanceId: providers[1]!.instanceId,
          model: expected,
        });
    }
  });

  it.effect("does not wait for an account that is off for the project", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const armed = yield* Queue.unbounded<string>();
      const thread = failedThread(60_000, -HOUR_MS);
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.updateService(ProjectionStore.ProjectionStoreV2, (store) => ({
          ...store,
          getLimitRecoveryCandidates: () => Effect.succeed([thread]),
          getLimitRecoveryWakeAt: () => Effect.succeed(null),
        })),
        Layer.updateService(Orchestrator.OrchestratorV2, (orchestrator) => ({
          ...orchestrator,
          autoArmLimitRecovery: (command) =>
            Queue.offer(armed, command.threadId).pipe(Effect.asVoid),
        })),
        Layer.updateService(ProviderRegistry.ProviderRegistry, (registry) => ({
          ...registry,
          getProviders: Effect.succeed(providers),
        })),
        Layer.provideMerge(
          Layer.mergeAll(
            ProviderReplayHarness.layerWithRegistry(
              { name: "account-off-for-project" },
              ProviderAdapterRegistry.layerFromAdapters([]),
              { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
            ),
            Scheduler.layer,
            ProviderRegistry.layerEmpty,
            ServerSettings.layerTest({
              ...settings,
              projectSettingsOverrides: {
                [thread.projectId]: {
                  providerInstances: {
                    [ProviderInstanceId.make("claude_personal")]: { enabled: false },
                  },
                },
              },
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("5 seconds");
        assert.include(yield* Queue.takeAll(armed), thread.id);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("tries a switch again after a failure that was no refusal", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const attempts = yield* Queue.unbounded<number>();
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.updateService(ProjectionStore.ProjectionStoreV2, (store) => ({
          ...store,
          getLimitRecoveryCandidates: () => Effect.succeed([justLimited]),
          getLimitRecoveryWakeAt: () => Effect.succeed(null),
        })),
        Layer.updateService(Orchestrator.OrchestratorV2, (orchestrator) => ({
          ...orchestrator,
          autoArmLimitRecovery: () => Effect.void,
        })),
        Layer.updateService(ThreadManagement.ThreadManagementService, (threads) => ({
          ...threads,
          dispatch: () =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) => Queue.offer(attempts, now - nowMs)),
              Effect.andThen(Effect.die("database is locked")),
            ),
        })),
        Layer.updateService(ProviderRegistry.ProviderRegistry, (registry) => ({
          ...registry,
          getProviders: Effect.succeed(providers),
        })),
        Layer.provideMerge(
          Layer.mergeAll(
            ProviderReplayHarness.layerWithRegistry(
              { name: "account-switch-retry" },
              ProviderAdapterRegistry.layerFromAdapters([]),
              { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
            ),
            Scheduler.layer,
            ProviderRegistry.layerEmpty,
            ServerSettings.layerTest(settings),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const first = yield* Queue.take(attempts);
        yield* TestClock.adjust("70 seconds");
        const second = yield* Queue.take(attempts);
        assert.isAtLeast(second - first, 60_000);
        assert.isAtMost(second - first, 65_000);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("retries a burst and a missing target before snoozing", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const dispatched = yield* Queue.unbounded<readonly [string, string]>();
      const armed = yield* Queue.unbounded<string>();
      const first = failedThread(60_000, -30_000);
      const second = {
        ...first,
        id: ThreadId.make("thread:second"),
        latestRunId: RunId.make("run:second"),
      };
      // A model picked since the failure skips the switch, not the usual recovery,
      // and its account still counts as spent, also once recovery snoozes it.
      const personal = ProviderInstanceId.make("claude_personal");
      const changed = {
        ...first,
        id: ThreadId.make("thread:changed"),
        providerInstanceId: personal,
        modelSelection: { instanceId: personal, model: "sonnet" },
      };
      const snoozed = {
        ...changed,
        snoozedUntil: DateTime.makeUnsafe(nowMs + HOUR_MS),
        limitRecovery: {
          runId: changed.latestRunId!,
          resetAt: changed.usageLimitResetAt!,
          autoResume: true,
        },
      };
      const spare = ProviderInstanceId.make("claude_spare");
      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: "account-recovery" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      );
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.updateService(ProjectionStore.ProjectionStoreV2, (store) => ({
          ...store,
          getLimitRecoveryCandidates: () =>
            Clock.currentTimeMillis.pipe(
              Effect.map((now) => (now === nowMs ? [first, second, changed] : [second, snoozed])),
            ),
          getLimitRecoveryWakeAt: () => Effect.succeed(null),
        })),
        Layer.updateService(Orchestrator.OrchestratorV2, (orchestrator) => ({
          ...orchestrator,
          autoArmLimitRecovery: (command) =>
            Queue.offer(armed, command.threadId).pipe(Effect.asVoid),
        })),
        Layer.updateService(ThreadManagement.ThreadManagementService, (threads) => ({
          ...threads,
          dispatch: (command) =>
            command.type === "message.dispatch"
              ? Queue.offer(dispatched, [
                  command.threadId,
                  command.modelSelection!.instanceId,
                ] as const).pipe(Effect.as({} as never))
              : Effect.die("Expected an account-switch message dispatch"),
        })),
        Layer.updateService(ProviderRegistry.ProviderRegistry, (registry) => ({
          ...registry,
          getProviders: Effect.succeed([...providers, claude(spare, 30)]),
        })),
        Layer.provideMerge(
          Layer.mergeAll(
            runtime,
            Scheduler.layer,
            ProviderRegistry.layerEmpty,
            ServerSettings.layerTest({
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [spare]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
              },
              snoozeLimitedThreads: true,
              autoResumeLimitedThreads: true,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        assert.deepEqual(yield* Queue.take(dispatched), [first.id, spare]);
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* Queue.takeAll(armed), [changed.id]);
        assert.deepEqual(yield* Queue.takeAll(dispatched), [[second.id, spare]]);
      }).pipe(Effect.provide(layer));
    }),
  );
});

it.effect("keeps one conversation working across accounts without a user", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const driver = ProviderDriverKind.make("codex");
    const model = "gpt-test";
    const [a, b, c] = ["codex_a", "codex_b", "codex_c"].map((id) =>
      ProviderInstanceId.make(id),
    ) as [ProviderInstanceId, ProviderInstanceId, ProviderInstanceId];
    const cwd = yield* checkpointWorkspace("account-switch");
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const adapter = (
      instanceId: ProviderInstanceId,
    ): ProviderAdapter.ProviderAdapter["Service"] => {
      const scripted = McpToolkitSupport.makeScriptedProviderAdapter({
        instanceId,
        driver,
        model,
        cwd,
        capabilities: ClaudeProviderCapabilities,
        turns,
      });
      return {
        ...scripted,
        openSession: (input) =>
          scripted.openSession(input).pipe(
            Effect.map((session) => ({
              ...session,
              resumeTurn: (turn) => session.startTurn(ProviderAdapter.resumeTurnInput(turn)),
            })),
          ),
      };
    };
    const usage = new Map<ProviderInstanceId, { usedPercent: number; resetsAt?: string }>([
      [a, { usedPercent: 40 }],
      [b, { usedPercent: 10 }],
      [c, { usedPercent: 50 }],
    ]);
    const account = (instanceId: ProviderInstanceId): ServerProvider => ({
      instanceId,
      driver,
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-19T11:00:00.000Z",
      models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-10-19T11:00:00.000Z",
        windows: [{ id: "primary", kind: "session", label: "Session", ...usage.get(instanceId)! }],
      },
    });
    const settings = {
      fallbackToAvailableAccounts: true,
      providerInstances: Object.fromEntries([a, b, c].map((id) => [id, { driver, enabled: true }])),
    };
    let switchesToC = 0;
    let databaseLocked = false;
    const base = McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-account-switch-",
      name: "account-switch",
      settings,
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: (threadId, fields, filter) =>
          Effect.suspend(() =>
            // Only the read that plans the message takes the runs.
            databaseLocked && fields.some((field) => field === "runs")
              ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))
              : store.getThreadRecords(threadId, fields, filter),
          ),
      }),
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(
        [
          adapter(a),
          // Its saved sign-in no longer works, which only shows when a session opens.
          {
            ...adapter(b),
            openSession: (input) =>
              Effect.fail(
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver,
                  providerSessionId: input.providerSessionId,
                  cause: "Sign in again",
                }),
              ),
          },
          adapter(c),
        ],
        { continuationKeys: { [a]: "shared", [b]: "shared", [c]: "shared" } },
      ),
    });
    const layerTest = UsageLimitRecoveryWorker.layer.pipe(
      Layer.updateService(ThreadManagement.ThreadManagementService, (threads) => ({
        ...threads,
        // The orchestrator cannot read the thread for the first switch to C.
        dispatch: (command) =>
          Effect.suspend(() => {
            databaseLocked =
              command.type === "message.dispatch" &&
              command.modelSelection?.instanceId === c &&
              switchesToC++ === 0;
            return threads.dispatch(command);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                databaseLocked = false;
              }),
            ),
          ),
      })),
      Layer.updateService(ProviderRegistry.ProviderRegistry, (registry) => ({
        ...registry,
        getProviders: Effect.sync(() => [a, b, c].map(account)),
      })),
      Layer.provide(ProviderRegistry.layerEmpty),
      Layer.provideMerge(Scheduler.layer),
      Layer.provideMerge(base),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:account-switch");
      const watchRun = (instanceId: ProviderInstanceId, status: OrchestrationV2Run["status"]) =>
        eventSink.latestSequence().pipe(
          Effect.flatMap((afterSequence) =>
            orchestrator.streamDomainEventsFrom(afterSequence).pipe(
              Stream.filter(
                (event) =>
                  (event.type === "run.created" || event.type === "run.updated") &&
                  event.payload.providerInstanceId === instanceId &&
                  event.payload.status === status,
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            ),
          ),
        );
      const watchTurnRunning = eventSink.latestSequence().pipe(
        Effect.flatMap((afterSequence) =>
          orchestrator.streamDomainEventsFrom(afterSequence).pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          ),
        ),
      );
      const hitLimit = Effect.fnUntraced(function* (
        resetInMinutes: number,
        namesReset: "failure and report" | "report" | "neither" = "failure and report",
      ) {
        const { turn, events } = turns.at(-1)!;
        const now = yield* DateTime.now;
        const reportedAt = DateTime.formatIso(DateTime.add(now, { minutes: resetInMinutes }));
        const resetAt = namesReset === "failure and report" ? reportedAt : null;
        usage.set(turn.modelSelection.instanceId, {
          usedPercent: 100,
          ...(namesReset === "neither" ? {} : { resetsAt: reportedAt }),
        });
        const providerTurn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.at(
          -1,
        )!;
        yield* Queue.offerAll(events, [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...providerTurn, status: "failed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: providerTurn.providerThreadId,
            providerTurnId: providerTurn.id,
            runOrdinal: turn.runOrdinal,
            failureItemOrdinal: 1,
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Usage limit reached.",
              code: null,
              retryable: null,
              resetAt,
            },
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>);
      });

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:account-switch"),
        title: "Long task",
        modelSelection: { instanceId: a, model },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const runningOnA = yield* watchTurnRunning;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start"),
        threadId,
        messageId: MessageId.make("message:start"),
        text: "Build the feature",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(runningOnA);

      // B is chosen with no clock tick in between, cannot open a session, and C takes over.
      const startingOnB = yield* watchRun(b, "starting");
      const startingOnC = yield* watchRun(c, "starting");
      yield* hitLimit(45);
      yield* Fiber.join(startingOnB);
      for (let attempt = 0; attempt < 5; attempt++) {
        yield* worker.drain();
        yield* TestClock.adjust("1 second");
      }
      yield* Fiber.join(startingOnC);
      const runningOnC = yield* watchTurnRunning;
      yield* worker.drain();
      yield* Fiber.join(runningOnC);

      // C resets in five hours but A is back in under one, so the thread returns to A.
      const armed = yield* eventSink.latestSequence().pipe(
        Effect.flatMap((afterSequence) =>
          orchestrator.streamDomainEventsFrom(afterSequence).pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.metadata-updated" &&
                event.payload.limitRecovery?.autoResume === true,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          ),
        ),
      );
      yield* hitLimit(300);
      yield* Fiber.join(armed);
      yield* TestClock.adjust("40 minutes");
      assert.lengthOf(turns, 2);
      const backOnA = yield* watchRun(a, "starting");
      yield* TestClock.adjust("5 minutes");
      yield* Fiber.join(backOnA);
      const runningAgain = yield* watchTurnRunning;
      yield* worker.drain();
      yield* Fiber.join(runningAgain);

      // A names no reset now. The thread still waits, and moves to C once that one reopens.
      usage.set(b, { usedPercent: 100 });
      yield* hitLimit(0, "neither");
      yield* worker.drain();
      yield* TestClock.adjust("254 minutes");
      assert.lengthOf(turns, 3);
      // The user can turn this wait off and on again, but not pick another time.
      const wait = (yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery!;
      const setWait = (name: string, resetAt: string, autoResume: boolean) =>
        orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`wait:${name}`),
            threadId,
            limitRecovery: { runId: wait.runId, resetAt, autoResume, snooze: false },
          })
          .pipe(Effect.exit);
      const otherTime = DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 1 }));
      assert.equal((yield* setWait("other-time", otherTime, true))._tag, "Failure");
      assert.equal((yield* setWait("off", wait.resetAt, false))._tag, "Success");
      yield* TestClock.adjust("30 seconds");
      assert.lengthOf(turns, 3);
      assert.equal((yield* setWait("on", wait.resetAt, true))._tag, "Success");
      const backOnC = yield* watchRun(c, "starting");
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(backOnC);
      const runningOnCAgain = yield* watchTurnRunning;
      yield* worker.drain();
      yield* Fiber.join(runningOnCAgain);

      // Only C's usage report says when it reopens. With every other account out, it resumes there.
      yield* hitLimit(20, "report");
      yield* worker.drain();
      yield* TestClock.adjust("19 minutes");
      assert.lengthOf(turns, 4);
      const resumedOnC = yield* watchRun(c, "starting");
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(resumedOnC);
      const runningOnCLast = yield* watchTurnRunning;
      yield* worker.drain();
      yield* Fiber.join(runningOnCLast);

      assert.deepEqual(
        turns.map((entry) => entry.turn.modelSelection.instanceId),
        [a, c, a, c, c],
      );
      assert.deepEqual(
        new Set(turns.map((entry) => entry.turn.providerThread.nativeThreadRef?.nativeId)).size,
        1,
      );
    }).pipe(Effect.provide(layerTest));
  }),
);
