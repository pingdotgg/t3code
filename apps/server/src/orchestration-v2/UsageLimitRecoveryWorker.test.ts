import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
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
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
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
import * as SubscriptionRef from "effect/SubscriptionRef";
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
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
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
      ProviderRegistry.layerEmpty,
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

it.effect.each([
  {
    name: "resumes early on up to three refills while a refusal repeats the reset",
    readings: [[100], [0]],
  },
  {
    name: "resumes early, then keeps its reset when a refusal has none",
    readings: [[100], [0]],
    refusedWithoutReset: true,
  },
  {
    name: "resumes early again when the resumed run uses up the new allowance",
    readings: [[100], [0]],
    newLimit: true,
  },
  {
    name: "resumes early when the window runs out and refills between two sweeps",
    readings: [[100], [20]],
    betweenSweeps: true,
  },
  {
    name: "reads usage itself to find the refill",
    // An empty reading is a failed one.
    readings: [[]],
    rereads: [[], [100], [0]],
  },
  {
    name: "resumes early once a full read confirms a streamed refill",
    // No full reading succeeded, so only streamed updates showed the limit.
    readings: [[]],
    rereads: [[0]],
    streamed: true,
  },
  { name: "waits while the window stays near its limit", readings: [[100], [99]], waits: true },
  { name: "waits when the readings miss the limit", readings: [[40], [41]], waits: true },
  {
    name: "waits while a reading omits another used-up window",
    readings: [[100, 100], [0]],
    waits: true,
  },
  {
    name: "waits out a snooze the user chose before the automatic arm",
    readings: [[95]],
    rereads: [[100], [20]],
    manualSnooze: true,
  },
])("a thread armed until the reset $name", (row) =>
  Effect.gen(function* () {
    const { readings, rereads, streamed, refusedWithoutReset, newLimit, manualSnooze } = row;
    const { betweenSweeps, waits } = row;
    const now = yield* DateTime.now;
    const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 4 }));
    const driver = ProviderDriverKind.make("codex");
    const instanceId = ProviderInstanceId.make("codex");
    const usage = yield* SubscriptionRef.make<ReadonlyArray<ServerProvider>>([]);
    const window = (usedPercent: number, index = 0) => ({
      id: index === 0 ? "primary" : "secondary",
      kind: index === 0 ? ("session" as const) : ("weekly" as const),
      label: index === 0 ? "Session" : "Weekly",
      usedPercent,
      resetsAt: resetAt,
    });
    const read = Effect.fnUntraced(function* (
      usedPercents: ReadonlyArray<number>,
      settle = !betweenSweeps,
    ) {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      yield* SubscriptionRef.set(usage, [
        {
          instanceId,
          driver,
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt,
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt,
            windows: usedPercents.map(window),
            ...(usedPercents.length === 0
              ? { unavailable: { reason: "probeFailed" as const } }
              : {}),
          },
        },
      ]);
      if (settle) yield* TestClock.adjust("10 seconds");
    });
    const pendingReads = [...(rereads ?? [])];
    let reads = 0;
    const answer = yield* Deferred.make<void>();
    if (!streamed) yield* Deferred.succeed(answer, undefined);
    const layerRegistry = Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (empty) => ({
        ...empty,
        getProviders: SubscriptionRef.get(usage),
        streamChanges: SubscriptionRef.changes(usage),
        refreshUsageLimits: () =>
          Effect.suspend(() => {
            reads++;
            return rereads
              ? Deferred.await(answer).pipe(
                  Effect.andThen(read(pendingReads.shift() ?? [0], false)),
                )
              : Effect.void;
          }),
      })),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
    const layerTest = Layer.mergeAll(
      ProviderReplayHarness.layerWithRegistry(
        { name: "usage-limit-early-refill" },
        ProviderAdapterRegistry.layerSingle(
          McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId,
            driver,
            model: "gpt-5.4",
            cwd: process.cwd(),
            capabilities: CodexProviderCapabilities,
            turns: [],
          }),
        ),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      ),
      layerRegistry,
      Scheduler.layer,
      ServerSettings.layerTest({ autoResumeLimitedThreads: true, snoozeLimitedThreads: true }),
    );
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:early-refill");
      const getThread = orchestrator.getThreadProjection(threadId);
      const hitLimit = Effect.fnUntraced(function* (
        run: OrchestrationV2Run,
        failureResetAt: string | null = resetAt,
      ) {
        const at = yield* DateTime.now;
        yield* sink.write({
          events: [
            runEvent(
              `event:${run.id}:failed`,
              "run.updated",
              { ...run, status: "failed", completedAt: at },
              at,
            ),
            turnItemUpdatedEvent(
              `event:${run.id}:error`,
              {
                id: TurnItemId.make(`item:${run.id}:error`),
                type: "error",
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "failed",
                title: "Usage limit reached",
                startedAt: at,
                completedAt: at,
                updatedAt: at,
                failure: {
                  class: "usage_limit",
                  message: "Limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: failureResetAt,
                },
              },
              at,
            ),
          ],
        });
      });
      const run = makeRun(threadId, RunId.make("run:early-refill"), now, { status: "running" });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:early-refill:thread", makeThread(threadId, now), now),
          runEvent("event:early-refill:run", "run.created", run, now),
        ],
      });
      yield* hitLimit(run);
      const arm = (runId: RunId, armedResetAt: string) =>
        orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`early-refill:arm:${runId}`),
          threadId,
          limitRecovery: { runId, resetAt: armedResetAt, autoResume: true, snooze: true },
        });
      const snoozedUntil = DateTime.add(now, { hours: 1 });
      if (manualSnooze) {
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make("early-refill:manual-snooze"),
          threadId,
          snoozedUntil: DateTime.formatIso(snoozedUntil),
        });
      } else if (!betweenSweeps) yield* arm(run.id, resetAt);
      yield* Layer.build(UsageLimitRecoveryWorker.layer);
      // The sweep at startup arms the thread; the next is due after both readings are in.
      yield* TestClock.adjust(betweenSweeps ? "1 second" : "1 minute");
      assert.isTrue((yield* getThread).thread.limitRecovery?.autoResume);
      for (const usedPercents of readings) yield* read(usedPercents);
      if (rereads) {
        assert.equal(reads, 0);
        if (streamed) {
          for (const usedPercent of [100, 0]) {
            const [provider] = yield* SubscriptionRef.get(usage);
            yield* SubscriptionRef.set(usage, [
              {
                ...provider!,
                usageLimits: applyUsageLimitsUpdate({
                  previous: provider!.usageLimits,
                  update: {
                    windows: [window(usedPercent)],
                  },
                  checkedAt: DateTime.formatIso(yield* DateTime.now),
                })!,
              },
            ]);
            yield* TestClock.adjust("1 second");
          }
          yield* TestClock.adjust("10 seconds");
          assert.lengthOf((yield* getThread).runs, 1);
          yield* Deferred.succeed(answer, undefined);
        }
        yield* TestClock.adjust("2 minutes");
        for (let read = 1; read < rereads.length; read++) {
          assert.equal(reads, read);
          assert.lengthOf((yield* getThread).runs, 1);
          yield* TestClock.adjust("5 minutes");
        }
        assert.equal(reads, rereads.length);
        if (manualSnooze) {
          const { runs, thread } = yield* getThread;
          assert.lengthOf(runs, 1);
          assert.deepInclude(thread.limitRecovery, { autoResume: true, snooze: false });
          assert.deepEqual(thread.snoozedUntil, snoozedUntil);
          yield* TestClock.adjust("1 hour");
        }
        assert.lengthOf((yield* getThread).runs, 2);
        yield* TestClock.adjust("30 minutes");
        assert.equal(reads, rereads.length);
        return;
      }
      if (betweenSweeps) yield* TestClock.adjust("10 seconds");
      const { runs, thread } = yield* getThread;
      assert.lengthOf(runs, waits ? 1 : 2);
      if (waits) return;
      assert.isNull(thread.snoozedUntil);
      if (betweenSweeps) return;

      if (newLimit) {
        yield* TestClock.adjust("1 hour");
        const newResetAt = DateTime.formatIso(DateTime.add(now, { hours: 6 }));
        yield* hitLimit(runs[1]!, newResetAt);
        yield* arm(runs[1]!.id, newResetAt);
        yield* read([100]);
        yield* read([0]);
        assert.lengthOf((yield* getThread).runs, 3);
        return;
      }

      // Codex reports the same reset a second apart.
      const repeatedResetAt = DateTime.formatIso(DateTime.add(now, { hours: 4, seconds: 1 }));
      const earlyTries = refusedWithoutReset ? 1 : 3;
      for (let tries = 1; tries <= earlyTries; tries++) {
        const latest = (yield* getThread).runs;
        assert.lengthOf(latest, 1 + tries);
        yield* TestClock.adjust("30 seconds");
        yield* hitLimit(latest[tries]!, refusedWithoutReset ? null : repeatedResetAt);
        yield* read([100]);
        const refused = yield* getThread;
        assert.lengthOf(refused.runs, 1 + tries);
        assert.isTrue(refused.thread.limitRecovery?.explicitResume);
        yield* read([1]);
      }
      yield* TestClock.setTime(Date.parse(resetAt) - 1);
      assert.lengthOf((yield* getThread).runs, 1 + earlyTries);
      yield* TestClock.adjust("6 seconds");
      const resumed = (yield* getThread).runs;
      assert.lengthOf(resumed, 2 + earlyTries);

      // The early refusals used up none of the 2, 5 and 15 minute retries.
      yield* hitLimit(resumed[1 + earlyTries]!, null);
      yield* TestClock.adjust("130 seconds");
      assert.lengthOf((yield* getThread).runs, 3 + earlyTries);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("a resume names only the Claude subagents that failed with the limited turn", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const at = (seconds: number) => DateTime.makeUnsafe(startMs + seconds * 1_000);
    const settings = { autoResumeLimitedThreads: true, snoozeLimitedThreads: false };
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-stopped-subagents" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false, settings },
    );
    const threadId = ThreadId.make("thread:stopped-subagents");
    const launchRunId = RunId.make("run:launch");
    const limitedRunId = RunId.make("run:limited-wake");
    const claude = ProviderDriverKind.make("claudeAgent");
    const resetAt = DateTime.formatIso(at(60));
    const item = { threadId, nodeId: null, providerThreadId: null, providerTurnId: null } as const;
    const subagent = (
      name: string,
      endedAt: number,
      overrides: { status?: "failed" | "cancelled"; origin?: "provider_native" | "app_owned" } = {},
    ) =>
      turnItemUpdatedEvent(`event:${name}`, {
        ...item,
        id: TurnItemId.make(`item:${name}`),
        // The turn that launched them had already ended when the limit hit.
        runId: launchRunId,
        nativeItemRef: { driver: claude, nativeId: `agent-${name}`, strength: "strong" },
        parentItemId: null,
        ordinal: endedAt,
        status: overrides.status ?? "failed",
        title: name,
        startedAt: at(0),
        completedAt: at(endedAt),
        updatedAt: at(endedAt),
        type: "subagent",
        subagentId: NodeId.make(`node:${name}`),
        origin: overrides.origin ?? "provider_native",
        driver: claude,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        childThreadId: null,
        prompt: name,
        result: null,
      });

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* sink.write({
        events: [
          threadCreatedEvent(
            "event:thread",
            makeThread(threadId, at(0), {
              limitRecovery: { runId: limitedRunId, resetAt, autoResume: true },
            }),
            at(0),
          ),
          runEvent(
            "event:launch",
            "run.created",
            makeRun(threadId, launchRunId, at(0), { status: "completed", completedAt: at(10) }),
            at(10),
          ),
          subagent("earlier", 5),
          subagent("limited", 20),
          subagent("user-stopped", 21, { status: "cancelled" }),
          subagent("delegated", 22, { origin: "app_owned" }),
          runEvent(
            "event:limited-run",
            "run.created",
            makeRun(threadId, limitedRunId, at(20), {
              ordinal: 2,
              status: "failed",
              rootNodeId: null,
              completedAt: at(30),
            }),
            at(30),
          ),
          // A queued message the user cancels while waiting never ran, so it ends no turn.
          runEvent(
            "event:cancelled-queued-run",
            "run.created",
            makeRun(threadId, RunId.make("run:cancelled-queued"), at(40), {
              ordinal: 3,
              status: "cancelled",
              startedAt: null,
              completedAt: at(40),
            }),
            at(40),
          ),
          turnItemUpdatedEvent("event:error", {
            ...item,
            id: TurnItemId.make("item:error"),
            runId: limitedRunId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 30,
            status: "failed",
            title: null,
            startedAt: at(30),
            completedAt: at(30),
            updatedAt: at(30),
            type: "error",
            failure: {
              class: "usage_limit",
              message: "Limit reached",
              code: null,
              retryable: null,
              resetAt,
            },
          }),
        ],
      });
      const resumed = yield* Deferred.make<string>();
      const management = yield* ThreadManagement.ThreadManagementService;
      yield* Layer.build(
        UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.succeed(ThreadManagement.ThreadManagementService, {
              ...management,
              dispatch: (command) =>
                (command.type === "message.dispatch"
                  ? Deferred.succeed(resumed, command.text)
                  : Effect.void
                ).pipe(Effect.andThen(Effect.die("captured"))),
            }),
          ),
          Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, store)),
        ),
      );
      yield* TestClock.adjust("65 seconds");
      assert.equal(
        yield* Deferred.await(resumed),
        [
          "Note: the usage limit was reached, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:",
          "- subagent: limited (id agent-limited; resume it with SendMessage to 'agent-limited')",
          "",
          "Continue where you left off.",
        ].join("\n"),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          baseRuntime,
          Scheduler.layer,
          ProviderRegistry.layerEmpty,
          ServerSettings.layerTest(settings),
        ),
      ),
    );
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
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
    { cancel: "after a long limit", cancelStatus: "failed", resumed: false },
    { cancel: "before a successful retry", cancelStatus: "failed", resumed: false },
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
          adapterRegistry: ProviderAdapterRegistry.layerSingle({
            ...adapter,
            openSession: (input) =>
              adapter
                .openSession(input)
                .pipe(Effect.map((session) => ({ ...session, isUsageLoginCurrent: () => true }))),
          }),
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
