import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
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
import { AccountFallback } from "./CommandPolicy.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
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
    lineage: {
      parentThreadId: null,
      rootThreadId: ThreadId.make("thread:limited"),
      relationshipToParent: null,
    },
  };
  return { ...candidate, latestRunModel: candidate.modelSelection.model };
};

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
    { cancel: "after a long limit", cancelStatus: "failed", resumed: false },
    { cancel: "before a successful retry", cancelStatus: "failed", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
    { cancel: "never, with a spare account", cancelStatus: null, resumed: false },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const spareId = ProviderInstanceId.make("claude_spare");
        const switches = cancel === "never, with a spare account";
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapterOptions = {
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        };
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter(adapterOptions);
        const spareAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
          ...adapterOptions,
          instanceId: spareId,
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
            {
              ...adapter,
              openSession: (input) =>
                adapter
                  .openSession(input)
                  .pipe(Effect.map((session) => ({ ...session, isUsageLoginCurrent: () => true }))),
            },
            {
              ...spareAdapter,
              openSession: (input) =>
                spareAdapter.openSession(input).pipe(
                  Effect.map((session) => ({
                    ...session,
                    ensureThread: (thread) =>
                      session.ensureThread(thread).pipe(
                        Effect.map((ensured) => ({
                          ...ensured,
                          id: ProviderThreadId.make(`${ensured.id}:spare`),
                        })),
                      ),
                  })),
                ),
            },
          ]),
          providerRegistry: ProviderRegistry.layerEmpty,
          settings: {
            autoResumeLimitedThreads: true,
            fallbackToAvailableAccounts: switches,
            providerInstances: {
              [instanceId]: { driver, enabled: true },
              [spareId]: { driver, enabled: true },
            },
          },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.updateService(ProviderRegistry.ProviderRegistry, (registry) => ({
              ...registry,
              getProviders: Effect.succeed(
                [claude(instanceId, 40), claude(spareId, 20)].map((provider) => ({
                  ...provider,
                  models: [{ ...provider.models[0]!, slug: modelSelection.model }],
                })),
              ),
            })),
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
          const createParent = {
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
          } as const;
          yield* orchestrator.dispatch(createParent);
          const parentRunning = yield* turnRunning();
          const startParent = {
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          } as const;
          yield* orchestrator.dispatch(startParent);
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
          const sweep = Effect.suspend(() => sweeps.get("usage-limit-recovery")!);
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
          const queued =
            cancel === "after its limit"
              ? yield* service.sendToThread(scope, {
                  threadId: childThreadId,
                  message: "Also check the logs",
                  mode: "queue",
                  clientRequestId: "queue-before-limit",
                })
              : undefined;
          const now = yield* DateTime.now;
          if (cancel === "after its limit") {
            // A linked caller may wait on a thread without a local parent. Its own
            // resume must keep that wait open until the user cancels it.
            const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
              .providerTurns[0]!;
            const ended = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === parentRun.id &&
                event.payload.status === "failed",
            );
            yield* Queue.offer(turns[0]!.events, {
              type: "turn.terminal",
              driver,
              providerThreadId: parentTurn.providerThreadId,
              providerTurnId: parentTurn.id,
              runOrdinal: turns[0]!.turn.runOrdinal,
              failureItemOrdinal: 1,
              status: "failed",
              threadDisposition: "reusable",
              failure: {
                class: "usage_limit",
                message: "Limit reached",
                resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 5 })),
                code: null,
                retryable: false,
              },
            });
            yield* Fiber.join(ended);
            yield* worker.drain();
          }
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const successfulRetry = cancel === "before a successful retry";
          const longLimit = cancel === "after a long limit" || successfulRetry;
          const resetAt = DateTime.formatIso(
            DateTime.add(now, longLimit ? { minutes: 10 } : { minutes: 1 }),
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
                  resetAt,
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
            if (cancel === "never") {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("queue-follow-up"),
                threadId: childThreadId,
                messageId: MessageId.make("message:queue-follow-up"),
                text: "Check one more case",
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                notification: {
                  source: { kind: "subagent" },
                  outcome: "completed",
                  summary: "Done",
                  sourceRunId: child.turn.runId!,
                },
                createdBy: "agent",
                creationSource: "server",
              });
            }
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          if (switches) {
            const startTurn = Effect.fnUntraced(function* <E, R>(
              start: Effect.Effect<unknown, E, R>,
            ) {
              const running = yield* turnRunning();
              yield* start;
              yield* worker.drain();
              yield* Fiber.join(running);
              return turns.findLast((entry) => entry.turn.threadId === childThreadId)!;
            });
            const endTurn = Effect.fnUntraced(function* (
              { turn, events }: McpToolkitSupport.ScriptedStartedTurn,
              status: "completed" | "failed",
            ) {
              const providerTurn = (yield* orchestrator.getThreadProjection(
                turn.threadId,
              )).providerTurns.find((item) => item.runAttemptId === turn.attemptId)!;
              const ended = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === turn.runId &&
                  event.payload.status === status,
              );
              const terminal = {
                type: "turn.terminal",
                driver,
                providerThreadId: providerTurn.providerThreadId,
                providerTurnId: providerTurn.id,
                runOrdinal: turn.runOrdinal,
                threadDisposition: "reusable",
              } as const;
              yield* Queue.offer(
                events,
                status === "completed"
                  ? { ...terminal, status, failure: null }
                  : {
                      ...terminal,
                      status,
                      failureItemOrdinal: 1,
                      failure: {
                        class: "usage_limit",
                        message: "Limit reached",
                        resetAt: DateTime.formatIso(
                          DateTime.add(yield* DateTime.now, { minutes: 1 }),
                        ),
                        code: null,
                        retryable: null,
                      },
                    },
              );
              yield* Fiber.join(ended);
              yield* worker.drain();
            });
            const next = yield* startTurn(sweep);
            assert.equal(next.turn.modelSelection.instanceId, spareId);
            yield* endTurn(next, "completed");
            // The parent already heard about the limit, so the work done since is a new result.
            const { subagents } = yield* orchestrator.getThreadProjection(parentThreadId);
            assert.deepEqual(
              subagents.map((item) => [item.status, item.result !== null, item.completionWake]),
              [
                ["failed", true, "always"],
                ["completed", true, "always"],
              ],
            );
            const run = (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1);
            assert.equal(run?.manualContinuationOfRunId, child.turn.runId);
            assert.equal(run?.delegatedTaskId, subagents[1]!.id);
            // Another agent's follow-up stays quiet, and one still open keeps its task.
            yield* TestClock.adjust("2 minutes");
            const taskOf = Effect.fnUntraced(function* (runId: RunId) {
              const { runs } = yield* orchestrator.getThreadProjection(childThreadId);
              const id = runs.find((item) => item.id === runId)?.delegatedTaskId;
              const { subagents } = yield* orchestrator.getThreadProjection(parentThreadId);
              return subagents.find((item) => item.id === id)!;
            });
            const switchAccount = Effect.fnUntraced(function* (
              runId: RunId,
              accountId: ProviderInstanceId,
            ) {
              const commandId = CommandId.make(`switch:${runId}`);
              const { modelSelection: threadSelection } = (yield* orchestrator.getThreadProjection(
                childThreadId,
              )).thread;
              return yield* startTurn(
                orchestrator
                  .dispatch({
                    type: "message.dispatch",
                    commandId,
                    threadId: childThreadId,
                    messageId: MessageId.make(commandId),
                    manualContinuationOfRunId: runId,
                    modelSelection: { ...threadSelection, instanceId: accountId },
                    text: "Continue where you left off.",
                    attachments: [],
                    dispatchMode: { type: "start_immediately" },
                    createdBy: "agent",
                    creationSource: "server",
                  })
                  .pipe(
                    Effect.provideService(AccountFallback, {
                      commandId,
                      threadSelection,
                      requestedSelection: undefined,
                    }),
                  ),
              );
            });
            for (const [open, accountId] of [
              [false, instanceId],
              [true, spareId],
            ] as const) {
              const followup = yield* startTurn(
                orchestrator.dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`peer-follow-up:${open}`),
                  threadId: childThreadId,
                  messageId: MessageId.make(`message:peer-follow-up:${open}`),
                  senderThreadId: ThreadId.make("thread:peer"),
                  text: "One more question",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "agent",
                  creationSource: "mcp",
                }),
              );
              const limitedRunId = followup.turn.runId!;
              assert.isUndefined((yield* taskOf(limitedRunId)).completionWake);
              if (open) {
                // Work the follow-up delegated itself keeps its task waiting.
                yield* orchestrator.dispatch({
                  ...delegation,
                  commandId: CommandId.make("delegate-nested"),
                  parentThreadId: childThreadId,
                  parentRunId: limitedRunId,
                  parentNodeId: followup.turn.rootNodeId,
                });
                yield* worker.drain();
              }
              yield* endTurn(followup, "failed");
              const limitedTask = yield* taskOf(limitedRunId);
              assert.equal(limitedTask.result === null, open);
              const switched = yield* switchAccount(limitedRunId, accountId);
              const task = yield* taskOf(switched.turn.runId!);
              assert.equal(task.id === limitedTask.id, open);
              assert.isUndefined(task.completionWake);
              yield* endTurn(switched, "completed");
              if (!open) continue;
              // The nested result starts a run that belongs to the follow-up only through its message.
              const nested = turns.findLast(
                (entry) => entry.turn.threadId !== childThreadId && entry !== turns[0],
              )!;
              yield* endTurn(nested, "completed");
              const owner = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                (item) => item.id === limitedRunId,
              )!;
              const delivery = owner.delegatedCompletion!.delivery!;
              const wake = yield* startTurn(
                orchestrator.dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make("nested-result"),
                  threadId: childThreadId,
                  messageId: delivery.messageId,
                  text: "Nested work finished",
                  attachments: [],
                  dispatchMode: { type: "queue_after_active" },
                  createdBy: "agent",
                  creationSource: "server",
                  delegatedCompletion: {
                    parentRunId: limitedRunId,
                    generation: delivery.generation,
                    taskIds: delivery.taskIds,
                  },
                }),
              );
              assert.isUndefined(yield* taskOf(wake.turn.runId!));
              yield* endTurn(wake, "failed");
              const continued = yield* switchAccount(wake.turn.runId!, instanceId);
              const continuedTask = yield* taskOf(continued.turn.runId!);
              assert.isUndefined(continuedTask.completionWake);
              yield* endTurn(continued, "completed");
            }
            return;
          }
          if (cancel === "never") {
            // The child's own wake waits for the reset; the task and a linked parent's wait do not.
            const status = yield* service.taskStatus(scope, task.id);
            assert.deepInclude(status, {
              status: "failed",
              workState: "result_available",
              hasPendingChildRuns: false,
            });
            for (const runId of [child.turn.runId, undefined]) {
              const waited = yield* service.waitForThread(scope, {
                threadId: childThreadId,
                ...(runId ? { runId } : {}),
                untilDelegatedWorkSettled: true,
                timeoutMs: 1_000,
              });
              assert.deepInclude(waited, { status: "failed", timedOut: false });
            }
          }
          yield* sweep;
          yield* worker.drain();
          if (cancel === "after its limit") {
            const parent = yield* orchestrator.getThreadProjection(parentThreadId);
            const delivery = parent.runs[0]!.delegatedCompletion!.delivery!;
            yield* orchestrator.dispatch({
              ...startParent,
              commandId: CommandId.make("queue-delegated-result"),
              messageId: delivery.messageId,
              text: "Review finished",
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: {
                parentRunId: parentRun.id,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
            });
            const waiter = yield* service
              .waitForThread(
                { ...scope, thread: { ...scope.thread!, threadId: childThreadId } },
                {
                  threadId: parentThreadId,
                  runId: parentRun.id,
                  untilDelegatedWorkSettled: true,
                  timeoutMs: 1000,
                },
              )
              .pipe(Effect.forkScoped);
            yield* TestClock.adjust(0);
            assert.isUndefined(waiter.pollUnsafe());
            const { runId, resetAt } = parent.thread.limitRecovery!;
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              threadId: parentThreadId,
              commandId: CommandId.make("cancel-parent-auto-resume"),
              limitRecovery: { runId, resetAt, autoResume: false },
            });
            // A timeout rereads the projection. The metadata change must wake this wait first.
            assert.deepInclude(yield* Fiber.join(waiter), { status: "failed", timedOut: false });
          }
          if (cancel === "after its limit" || longLimit) cancelled = yield* cancelTask;
          if (longLimit) {
            // Only a provider turn that actually used the limited model can reopen it.
            yield* TestClock.adjust(1);
            const threadId = ThreadId.make("foreground");
            yield* orchestrator.dispatch({
              ...createParent,
              threadId,
              commandId: CommandId.make("create-foreground"),
            });
            const running = yield* turnRunning();
            yield* orchestrator.dispatch({
              ...startParent,
              threadId,
              commandId: CommandId.make("start-foreground"),
              messageId: MessageId.make("foreground"),
            });
            yield* worker.drain();
            yield* Fiber.join(running);
            const foreground = turns.find((entry) => entry.turn.threadId === threadId)!;
            const root = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
            const done = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === foreground.turn.runId &&
                event.payload.status === "completed",
            );
            yield* Queue.offer(foreground.events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                ...root,
                status: "completed",
                completedAt: yield* DateTime.now,
                model: successfulRetry ? modelSelection.model : "rerouted-model",
                turnTokenUsage: {
                  usageStatus: "complete",
                  usageScope: "main_agent",
                  hasSubagents: false,
                  inputTokens: 12,
                  outputTokens: 4,
                },
                nativeTurnRef: { driver, nativeId: "native-foreground", strength: "strong" },
              },
            });
            yield* Queue.offer(foreground.events, {
              type: "turn.terminal",
              driver,
              providerThreadId: root.providerThreadId,
              providerTurnId: root.id,
              runOrdinal: foreground.turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(done);
            yield* worker.drain();
            // Cancelling the snoozed task on its own does not refill its account.
            yield* orchestrator.dispatch({ ...delegation, commandId: CommandId.make("blocked") });
            const sibling = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).subagents.find((item) => item.id !== task.id)!;
            yield* worker.runOnce({
              launchSlot: { capacity: 1, release: Effect.void },
            });
            const blocked = yield* orchestrator.getThreadProjection(sibling.childThreadId!);
            if (successfulRetry) {
              assert.isTrue(turns.some((entry) => entry.turn.threadId === sibling.childThreadId));
            } else {
              assert.equal(blocked.runs[0]?.status, "failed");
              assert.isNull(blocked.runs[0]?.startedAt);
              const error = blocked.turnItems.find((item) => item.type === "error");
              assert.equal(error?.failure.class, "usage_limit");
              assert.equal(error?.failure.resetAt, resetAt);
              assert.include(error!.failure.message, resetAt);
              yield* worker.drain();
              const result = yield* service.taskStatus(scope, sibling.id);
              assert.equal(result.status, "failed");
              assert.equal(result.workState, "result_available");
              assert.include(result.summary ?? "", resetAt);
              assert.lengthOf(turns, 3);
              yield* sweep;
              yield* TestClock.adjust("10 minutes");
              yield* sweep;
              yield* worker.drain();
              const retried = turns.find((entry) => entry.turn.threadId === sibling.childThreadId);
              assert.include(retried?.turn.message.text ?? "", delegation.task);
            }
          }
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
          if (queued) {
            assert.equal(
              childAfter.runs.find((run) => run.id === queued.runId)?.status,
              "cancelled",
            );
            assert.isFalse(childAfter.thread.limitRecovery?.autoResume);
          }
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed
              ? ["Review the change", "Continue where you left off.", "Check one more case"]
              : queued
                ? ["Review the change", "Also check the logs"]
                : ["Review the change"],
          );
          if (resumed) {
            const followUp = childAfter.runs.find(
              (run) => run.userMessageId === "message:queue-follow-up",
            );
            assert.equal(followUp?.status, "queued");
            assert.notEqual(followUp?.queueHeld, true);
            // Restart after the worker scheduled the resume but before the provider received it.
            const unsent = childAfter.runs.find(
              (run) => run.usageLimitContinuationOfRunId === child.turn.runId,
            )!;
            assert.equal(unsent.status, "starting");
            const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
            yield* recovery.reconcile("startup");
            yield* orchestrator.recoverDelegatedTasks;
            const parent = yield* orchestrator.getThreadProjection(parentThreadId);
            const retired = parent.subagents.find((item) => item.id === unsent.delegatedTaskId);
            assert.equal(retired?.completionDelivery?.state, "disposed");
            yield* sweep;
          }
          yield* worker.drain();
          assert.lengthOf(
            turns.filter((entry) => entry.turn.threadId === childThreadId),
            resumed ? 2 : 1,
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});

describe("limitSwitchCommand", () => {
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
        settings,
        nowMs,
      ),
    );
    assert.isTrue(
      UsageLimitRecoveryWorker.hasPotentialSameModelAccount(
        justLimited,
        providers,
        settings,
        nowMs,
      ),
    );
    assert.isTrue(
      UsageLimitRecoveryWorker.hasPotentialSameModelAccount(
        justLimited,
        [providers[0]!, { ...providers[1]!, usageLimits: undefined }],
        settings,
        nowMs,
      ),
    );
    const model = providers[1]!.models[0]!;
    assert.isTrue(
      UsageLimitRecoveryWorker.hasPotentialSameModelAccount(
        justLimited,
        [
          providers[0]!,
          { ...providers[1]!, models: [{ ...model, slug: "opus", aliases: [model.slug] }] },
        ],
        settings,
        nowMs,
      ),
    );
    // An account the project turned off cannot take the thread over.
    assert.isFalse(
      UsageLimitRecoveryWorker.hasPotentialSameModelAccount(
        justLimited,
        providers,
        {
          ...settings,
          projectSettingsOverrides: {
            [justLimited.projectId]: {
              providerInstances: {
                [ProviderInstanceId.make("claude_personal")]: { enabled: false },
              },
            },
          },
        },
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
    // The user chose to wait for the reset; an automatic resume does not hold the switch.
    for (const explicitResume of [true, false]) {
      const command = UsageLimitRecoveryWorker.limitSwitchCommand(
        {
          ...justLimited,
          limitRecovery: {
            runId: justLimited.latestRunId!,
            resetAt: justLimited.usageLimitResetAt!,
            autoResume: true,
            explicitResume,
          },
        },
        input,
      );
      assert.equal(command === null, explicitResume);
    }
    // A workflow retries its own steps.
    assert.isNull(
      UsageLimitRecoveryWorker.limitSwitchCommand(
        { ...justLimited, lineage: { ...justLimited.lineage, workflowStep: true } },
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
