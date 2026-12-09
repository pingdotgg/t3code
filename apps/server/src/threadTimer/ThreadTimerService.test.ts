import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2StoredEvent,
  type ThreadTimerSnapshot,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { handleThreadTimerTool } from "./ThreadTimerMcpTool.ts";
import * as ThreadTimerService from "./ThreadTimerService.ts";
import * as ThreadTimerStore from "./ThreadTimerStore.ts";

const THREAD_ID = ThreadId.make("thread-timer-service");
const PROJECT_ID = ProjectId.make("project-timer-service");

interface RecordedSend {
  readonly threadId: ThreadId;
  readonly text: string;
  readonly mode: string;
  readonly createdBy: string;
  readonly creationSource: string;
}

interface RecordedNotice {
  readonly title: string | null;
  readonly message: string;
}

const makeTestLayer = () =>
  Effect.gen(function* () {
    const sentRef = yield* Ref.make<ReadonlyArray<RecordedSend>>([]);
    const noticesRef = yield* Ref.make<ReadonlyArray<RecordedNotice>>([]);
    const seqRef = yield* Ref.make(0);

    const dbLayer = NodeSqliteClient.layer({ filename: ":memory:" });
    const storeLayer = ThreadTimerStore.layer.pipe(Layer.provide(dbLayer));

    const threadManagementLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () =>
        Effect.succeed({
          id: THREAD_ID,
          projectId: PROJECT_ID,
          archivedAt: null,
          deletedAt: null,
          delegatedFrom: null,
        } as never),
      getThreadRecords: () =>
        Effect.succeed({
          thread: {
            id: THREAD_ID,
            projectId: PROJECT_ID,
            archivedAt: null,
            deletedAt: null,
          },
        } as never),
      getProjectThreadRecords: () =>
        Effect.succeed({
          thread: {
            id: THREAD_ID,
            projectId: PROJECT_ID,
            archivedAt: null,
            deletedAt: null,
          },
          runs: [],
          turnItems: [],
        } as never),
      sendToThread: (input) =>
        Ref.update(sentRef, (items) => [
          ...items,
          {
            threadId: input.threadId,
            text: input.text,
            mode: input.mode,
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          },
        ]).pipe(Effect.as({} as never)),
    });

    const eventSinkLayer = Layer.mock(EventSink.EventSinkV2)({
      write: (input) =>
        Effect.gen(function* () {
          const seq = yield* Ref.updateAndGet(seqRef, (n) => n + 1);
          for (const event of input.events) {
            if (event.type === "turn-item.updated" && event.payload.type === "system_notice") {
              const notice = { title: event.payload.title, message: event.payload.message };
              yield* Ref.update(noticesRef, (items) => [...items, notice]);
            }
          }
          return input.events.map(
            (event) => ({ sequence: seq, event }) as unknown as OrchestrationV2StoredEvent,
          );
        }),
    });

    const serviceLayer = ThreadTimerService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(storeLayer, threadManagementLayer, eventSinkLayer, IdAllocator.layer),
      ),
    );

    const mcpContextLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-timer-test"),
      capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
      issuedAt: 1_700_000_000_000,
      requestNamespace: "test",
      thread: {
        threadId: THREAD_ID,
        providerSessionId: "provider-session-timer-test",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
    });

    const fullLayer = Layer.mergeAll(
      dbLayer,
      storeLayer,
      threadManagementLayer,
      eventSinkLayer,
      IdAllocator.layer,
      serviceLayer,
      mcpContextLayer,
    );

    return { fullLayer, sentRef, noticesRef };
  });

it.effect("manages start, status, passive line, expiry wake, and clear lifecycle", () =>
  Effect.gen(function* () {
    const { fullLayer, sentRef } = yield* makeTestLayer();
    yield* Effect.gen(function* () {
      const timer = yield* ThreadTimerService.ThreadTimerService;
      const startMs = 1_700_000_000_000;

      const started = yield* timer.start({
        threadId: THREAD_ID,
        budgetSeconds: 600,
        nowMs: startMs,
      });
      assert.equal(started.elapsedSeconds, 0);
      assert.equal(started.remainingSeconds, 600);
      assert.equal(started.deadlineEpochMs, startMs + 600_000);

      // Passive per-turn clock line at 6m12s (62% used).
      const passiveLine = yield* ThreadTimerStore.passiveLineForThread(
        THREAD_ID,
        startMs + 372_000,
      );
      assert.equal(
        passiveLine,
        "[Time budget: 6m12s elapsed / 3m48s remaining of 10m00s (62% used)]",
      );

      // No 80% soft warning when sweeping before deadline.
      yield* timer.sweep(startMs + 480_000);
      assert.equal((yield* Ref.get(sentRef)).length, 0);

      // Expiry wake fires once when deadline is reached.
      yield* timer.sweep(startMs + 600_000);
      yield* timer.sweep(startMs + 605_000);
      const sent = yield* Ref.get(sentRef);
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0], {
        threadId: THREAD_ID,
        text: "[Time budget expired: 10m00s elapsed]",
        mode: "auto",
        createdBy: "agent",
        creationSource: "server",
      });

      const expiredStatus = yield* timer.status({
        threadId: THREAD_ID,
        nowMs: startMs + 605_000,
      });
      assert.equal(expiredStatus.active, true);
      assert.equal(expiredStatus.expired, true);
      assert.equal(expiredStatus.remainingSeconds, 0);
      assert.equal(expiredStatus.percentUsed, 100);

      const cleared = yield* timer.clear({ threadId: THREAD_ID });
      assert.equal(cleared.cleared, true);
      const afterClear = yield* ThreadTimerStore.passiveLineForThread(THREAD_ID, startMs + 610_000);
      assert.equal(afterClear, null);
    }).pipe(Effect.provide(fullLayer));
  }),
);

it.effect("handles /timer slash commands and emits system notices without starting turns", () =>
  Effect.gen(function* () {
    const { fullLayer, noticesRef, sentRef } = yield* makeTestLayer();
    yield* Effect.gen(function* () {
      const timer = yield* ThreadTimerService.ThreadTimerService;
      const startMs = 1_700_000_000_000;

      const ignored = yield* timer.handleSlashCommand({
        threadId: THREAD_ID,
        text: "regular user message",
        nowMs: startMs,
      });
      assert.equal(ignored.handled, false);

      const started = yield* timer.handleSlashCommand({
        threadId: THREAD_ID,
        text: "/timer 10m",
        commandId: CommandId.make("cmd-timer-start"),
        nowMs: startMs,
      });
      assert.equal(started.handled, true);

      const status = yield* timer.handleSlashCommand({
        threadId: THREAD_ID,
        text: "/timer status",
        commandId: CommandId.make("cmd-timer-status"),
        nowMs: startMs + 372_000,
      });
      assert.equal(status.handled, true);

      const cleared = yield* timer.handleSlashCommand({
        threadId: THREAD_ID,
        text: "/timer clear",
        commandId: CommandId.make("cmd-timer-clear"),
        nowMs: startMs + 373_000,
      });
      assert.equal(cleared.handled, true);

      const notices = yield* Ref.get(noticesRef);
      assert.deepEqual(notices, [
        { title: "Timer started", message: "Time budget set to 10m00s." },
        {
          title: "Timer status",
          message: "[Time budget: 6m12s elapsed / 3m48s remaining of 10m00s (62% used)]",
        },
        { title: "Timer cleared", message: "Active time budget cleared." },
      ]);
      assert.equal((yield* Ref.get(sentRef)).length, 0);
    }).pipe(Effect.provide(fullLayer));
  }),
);

it.effect("supports t3_timer MCP tool start, status, clear, and validation", () =>
  Effect.gen(function* () {
    const { fullLayer } = yield* makeTestLayer();
    yield* Effect.gen(function* () {
      const started = yield* handleThreadTimerTool({
        action: "start",
        budgetSeconds: 300,
        label: "bugfix",
      });
      assert.equal("remainingSeconds" in started && started.remainingSeconds, 300);
      assert.equal("elapsedSeconds" in started && started.elapsedSeconds, 0);

      const status = yield* handleThreadTimerTool({ action: "status" });
      assert.equal("active" in status && status.active, true);
      assert.equal("expired" in status && status.expired, false);

      const cleared = yield* handleThreadTimerTool({ action: "clear" });
      assert.equal("cleared" in cleared && cleared.cleared, true);

      const invalidExit = yield* Effect.exit(
        handleThreadTimerTool({ action: "start", budgetSeconds: 0 }),
      );
      assert.equal(invalidExit._tag, "Failure");
    }).pipe(Effect.provide(fullLayer));
  }),
);

it.effect("pause freezes the remaining budget and blocks expiry, resume re-arms it", () =>
  Effect.gen(function* () {
    const { fullLayer, sentRef } = yield* makeTestLayer();
    yield* Effect.gen(function* () {
      const timer = yield* ThreadTimerService.ThreadTimerService;
      const startMs = 1_700_000_000_000;

      yield* timer.start({ threadId: THREAD_ID, budgetSeconds: 600, nowMs: startMs });

      const paused = yield* timer.pause({ threadId: THREAD_ID, nowMs: startMs + 372_000 });
      assert.equal(paused?.pausedRemainingSeconds, 228);

      const pausedStatus = yield* timer.status({ threadId: THREAD_ID, nowMs: startMs + 900_000 });
      assert.equal(pausedStatus.paused, true);
      assert.equal(pausedStatus.expired, false);
      assert.equal(pausedStatus.remainingSeconds, 228);

      const pausedLine = yield* ThreadTimerStore.passiveLineForThread(THREAD_ID, startMs + 900_000);
      assert.equal(pausedLine, "[Time budget paused: 3m48s remaining of 10m00s]");

      // A paused timer never fires, even long past the original deadline.
      yield* timer.sweep(startMs + 900_000);
      assert.equal((yield* Ref.get(sentRef)).length, 0);

      // Pausing again is a no-op that keeps the original remaining budget.
      const repaused = yield* timer.pause({ threadId: THREAD_ID, nowMs: startMs + 950_000 });
      assert.equal(repaused?.pausedRemainingSeconds, 228);

      const resumed = yield* timer.resume({ threadId: THREAD_ID, nowMs: startMs + 1_000_000 });
      assert.equal(resumed?.pausedRemainingSeconds, null);
      assert.equal(resumed?.deadlineEpochMs, startMs + 1_000_000 + 228_000);

      // The re-armed timer expires on the shifted deadline, not the original one.
      yield* timer.sweep(startMs + 1_100_000);
      assert.equal((yield* Ref.get(sentRef)).length, 0);
      yield* timer.sweep(startMs + 1_228_000);
      const sent = yield* Ref.get(sentRef);
      assert.equal(sent.length, 1);
      assert.equal(sent[0]?.text, "[Time budget expired: 10m00s elapsed]");
    }).pipe(Effect.provide(fullLayer));
  }),
);

it.effect("extend grows the budget while running, paused, and expired", () =>
  Effect.gen(function* () {
    const { fullLayer, sentRef } = yield* makeTestLayer();
    yield* Effect.gen(function* () {
      const timer = yield* ThreadTimerService.ThreadTimerService;
      const startMs = 1_700_000_000_000;

      yield* timer.start({ threadId: THREAD_ID, budgetSeconds: 600, nowMs: startMs });

      // Running: the deadline moves out by the delta.
      const running = yield* timer.extend({
        threadId: THREAD_ID,
        deltaSeconds: 300,
        nowMs: startMs + 100_000,
      });
      assert.equal(running?.budgetSeconds, 900);
      assert.equal(running?.deadlineEpochMs, startMs + 900_000);

      // Paused: the frozen remainder grows without un-pausing.
      yield* timer.pause({ threadId: THREAD_ID, nowMs: startMs + 200_000 });
      const pausedExtended = yield* timer.extend({
        threadId: THREAD_ID,
        deltaSeconds: 60,
        nowMs: startMs + 250_000,
      });
      assert.equal(pausedExtended?.budgetSeconds, 960);
      assert.equal(pausedExtended?.pausedRemainingSeconds, 760);

      // Expired: extending un-expires cleanly and re-arms the deadline.
      yield* timer.resume({ threadId: THREAD_ID, nowMs: startMs + 300_000 });
      yield* timer.sweep(startMs + 300_000 + 760_000);
      assert.equal((yield* Ref.get(sentRef)).length, 1);
      const revived = yield* timer.extend({
        threadId: THREAD_ID,
        deltaSeconds: 120,
        nowMs: startMs + 1_070_000,
      });
      assert.equal(revived?.expiredNotifiedAtMs, null);
      assert.equal(revived?.deadlineEpochMs, startMs + 1_070_000 + 120_000);
      const status = yield* timer.status({ threadId: THREAD_ID, nowMs: startMs + 1_070_000 });
      assert.equal(status.expired, false);
      assert.equal(status.remainingSeconds, 120);
    }).pipe(Effect.provide(fullLayer));
  }),
);

it.effect("subscribe emits the initial snapshot and every mutation", () =>
  Effect.gen(function* () {
    const { fullLayer } = yield* makeTestLayer();
    yield* Effect.gen(function* () {
      const timer = yield* ThreadTimerService.ThreadTimerService;

      const collectedRef = yield* Ref.make<ReadonlyArray<ThreadTimerSnapshot>>([]);
      const firstSeen = yield* Deferred.make<void>();
      const allSeen = yield* Deferred.make<void>();
      yield* timer.subscribe().pipe(
        Stream.runForEach((snapshot) =>
          Ref.updateAndGet(collectedRef, (items) => [...items, snapshot]).pipe(
            Effect.flatMap((items) =>
              items.length === 1
                ? Deferred.succeed(firstSeen, undefined).pipe(Effect.asVoid)
                : items.length >= 6
                  ? Deferred.succeed(allSeen, undefined).pipe(Effect.asVoid)
                  : Effect.void,
            ),
          ),
        ),
        Effect.forkChild,
      );

      // The subscription is live once the initial snapshot lands.
      yield* Deferred.await(firstSeen);

      const startedResult = yield* timer.mutate({
        action: "start",
        threadId: THREAD_ID,
        budgetSeconds: 600,
        label: "ship it",
      });
      assert.equal(startedResult.timer?.threadId, THREAD_ID);
      assert.equal(startedResult.timer?.budgetSeconds, 600);
      yield* timer.mutate({ action: "pause", threadId: THREAD_ID });
      yield* timer.mutate({ action: "resume", threadId: THREAD_ID });
      yield* timer.mutate({ action: "extend", threadId: THREAD_ID, deltaSeconds: 300 });
      const clearedResult = yield* timer.mutate({ action: "clear", threadId: THREAD_ID });
      assert.equal(clearedResult.timer, null);

      yield* Deferred.await(allSeen);
      const snapshots = yield* Ref.get(collectedRef);
      assert.equal(snapshots.length, 6);
      assert.equal(snapshots[0]?.timers.length, 0);

      const started = snapshots[1]?.timers[0];
      assert.equal(started?.threadId, THREAD_ID);
      assert.equal(started?.budgetSeconds, 600);
      assert.equal(started?.label, "ship it");
      assert.equal(started?.pausedRemainingSeconds, null);

      assert.equal(typeof snapshots[2]?.timers[0]?.pausedRemainingSeconds, "number");
      assert.equal(snapshots[3]?.timers[0]?.pausedRemainingSeconds, null);
      assert.equal(snapshots[4]?.timers[0]?.budgetSeconds, 900);
      assert.equal(snapshots[5]?.timers.length, 0);
    }).pipe(Effect.provide(fullLayer));
  }),
);
