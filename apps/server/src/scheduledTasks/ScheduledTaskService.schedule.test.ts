import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import {
  makeMessage,
  makeProviderThread,
  makeRun,
  makeThread,
} from "../../testkit/PersistenceFixtures.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect("keeps one queued occurrence of a recurring task while its bound thread is busy", () =>
  Effect.gen(function* () {
    const startIso = "2026-07-01T09:00:00.000Z";
    const startAt = DateTime.makeUnsafe(startIso);
    yield* TestClock.setTime(Date.parse(startIso));

    const threadId = ThreadId.make("thread:busy");
    const projectId = ProjectId.make("project-busy-thread");

    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const outcomeDuringLookup = yield* Ref.make(false);
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const sentNow: Array<RunId> = [];
    const sql = yield* SqlClient.SqlClient;
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    } as const;

    const serviceLayer = makeScheduledTaskServiceLayer({
      sql,
      adapters: [
        makeCapturingCodexAdapter(capturedTurns, {
          response: "ok",
          modelSelection,
          holdTurn: Effect.never,
        }),
      ],
      // Capture the poll pass so the test drives each due interval directly.
      scheduler: {
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      },
      decorateLaunch: (real) => ({
        ...real,
        isNonGitProject: () => Effect.succeed(false),
      }),
      decorateThreadManagement: (real) => ({
        ...real,
        steerQueuedRun: (input) =>
          real
            .steerQueuedRun(input)
            .pipe(
              Effect.tap((steered) =>
                steered ? Effect.sync(() => void sentNow.push(input.queuedRunId)) : Effect.void,
              ),
            ),
        getThreadRecords: (id, fields, filter) =>
          Effect.gen(function* () {
            if (
              fields.some((field) => field === "messages") &&
              (yield* Ref.get(outcomeDuringLookup))
            ) {
              yield* Ref.set(outcomeDuringLookup, false);
              yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed',
                last_run_error = 'Provider failed' WHERE task_id = 'scheduled-task:busy-thread'`;
            }
            return yield* real.getThreadRecords(id, fields, filter);
          }).pipe(Effect.orDie),
      }),
    });

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;

      // Seed the bound thread and start a real running turn held open by the fake adapter.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:busy:thread"),
            type: "thread.created",
            threadId,
            occurredAt: startAt,
            payload: makeThread(threadId, startAt, { projectId }),
          },
        ],
      });
      yield* threadManagement.sendToThread({
        commandId: CommandId.make("command:seed-busy-turn"),
        projectId,
        threadId,
        messageId: MessageId.make("message:active"),
        text: "Working on task",
        attachments: [],
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        mode: "auto",
      });
      yield* effectWorker.drain();
      yield* threadManagement
        .streamStoredEventsFrom({
          threadId,
          afterSequence: 0,
          eventType: "provider-turn.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.runHead,
        );

      const input = yield* decodeUpsertInput({
        id: "scheduled-task:busy-thread",
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const { task } = yield* service.upsert(input);

      const runPoll = (taskId: ScheduledTaskId = task.id) =>
        Effect.gen(function* () {
          const before = (yield* service.list()).tasks.find((candidate) => candidate.id === taskId);
          yield* Effect.flatten(Ref.get(runDueWork));
          yield* service.subscribeList().pipe(
            Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === taskId)),
            Stream.filter(
              (current) =>
                current !== undefined &&
                current.lastRunStatus !== "running" &&
                (current.nextRunAt !== before?.nextRunAt ||
                  current.updatedAt !== before?.updatedAt),
            ),
            Stream.runHead,
          );
        });

      for (let interval = 0; interval < 3; interval++) {
        yield* TestClock.adjust("61 seconds");
        yield* runPoll();
        // Each late poll keeps the next occurrence on the task's minute cadence.
        expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(
          `2026-07-01T09:0${interval + 2}:00.000Z`,
        );
      }

      const queuedOccurrencesOf = (taskId: typeof task.id) =>
        threadManagement.getThreadRecords(threadId, ["runs", "messages"]).pipe(
          Effect.map(
            ({ runs, messages }) =>
              runs
                .filter((run) => run.status === "queued")
                .map((run) => messages.find((message) => message.id === run.userMessageId))
                .filter((message) => message?.scheduledTaskId === taskId).length,
          ),
        );
      const queuedOccurrences = queuedOccurrencesOf(task.id);
      expect(yield* queuedOccurrences).toBe(1);
      // Skipped intervals still move the schedule forward.
      const [listed] = (yield* service.list()).tasks;
      expect(Date.parse(listed?.nextRunAt ?? "")).toBeGreaterThan(
        Date.parse("2026-07-01T09:03:03.000Z"),
      );
      // Accepted is not delivered: the agent has not read the waiting copy.
      expect(listed?.lastRunQueued).toBe(true);

      // A steering task sends the waiting copy now instead of skipping or adding a second one.
      yield* service.upsert({ ...input, sendMode: "auto" });
      yield* TestClock.adjust("61 seconds");
      yield* runPoll();
      expect(sentNow).toHaveLength(1);

      // Promotion removed the queued run while the unread steer is still in flight; the next
      // interval sees the unread steer and does not enqueue a second copy.
      yield* TestClock.adjust("61 seconds");
      yield* runPoll();
      const recordsAfterSteer = yield* threadManagement.getThreadRecords(threadId, ["messages"]);
      expect(
        recordsAfterSteer.messages.filter((message) => message.scheduledTaskId === task.id),
      ).toHaveLength(1);

      // The provider declines the steer and its message returns to a held queue.
      yield* effectWorker.drain();
      const declinedMessage = recordsAfterSteer.messages.find(
        (message) => message.scheduledTaskId === task.id,
      )!;
      const heldRunId = RunId.make("run:held-requeued");
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:busy:steer-requeued"),
            type: "run.created",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: makeRun(threadId, heldRunId, yield* DateTime.now, {
              ordinal: 3,
              status: "queued",
              queuePosition: 1,
              queueHeld: true,
              userMessageId: declinedMessage.id,
            }),
          },
        ],
      });
      yield* service.upsert({ ...input, sendMode: "queue" });
      yield* TestClock.adjust("61 seconds");
      yield* runPoll();
      const [blocked] = (yield* service.list()).tasks;
      expect(blocked?.lastRunStatus).toBe("failed");
      expect(blocked?.lastRunError).toBe(
        "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.",
      );
      expect(yield* queuedOccurrences).toBe(1);

      // The prior run can finish while the poll is looking up its held occurrence.
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'succeeded', last_run_error = NULL
        WHERE task_id = ${task.id}`;
      yield* Ref.set(outcomeDuringLookup, true);
      yield* TestClock.adjust("61 seconds");
      yield* runPoll();
      const [raced] = (yield* service.list()).tasks;
      expect(raced?.lastRunStatus).toBe("failed");
      expect(raced?.lastRunError).toBe("Provider failed");
      expect(Date.parse(raced?.nextRunAt ?? "")).toBeGreaterThan(
        Date.parse(blocked?.nextRunAt ?? ""),
      );

      // Run now is an explicit request, so it still queues behind the held one.
      yield* service.runNow({ id: task.id });
      expect(yield* queuedOccurrences).toBe(2);

      // Once the queued copies start, the next interval sends again.
      const beforeStart = yield* threadManagement.getThreadRecords(threadId, ["runs"]);
      const queuedRuns = beforeStart.runs.filter((run) => run.status === "queued");
      const nowRunning = yield* DateTime.now;
      yield* eventSink.write({
        events: queuedRuns.map((run, index) => ({
          id: EventId.make(`seed:busy:start-queued:${index}`),
          type: "run.updated" as const,
          threadId,
          occurredAt: nowRunning,
          payload: { ...run, status: "running" as const, startedAt: nowRunning },
        })),
      });
      yield* TestClock.adjust("61 seconds");
      yield* runPoll();
      expect(yield* queuedOccurrences).toBe(1);
      const [resumed] = (yield* service.list()).tasks;
      expect(resumed?.lastRunStatus).toBe("succeeded");
      expect(resumed?.lastRunError).toBeNull();

      // A one-time task's only scheduled occurrence still sends behind a queued Run now.
      const { task: once } = yield* service.upsert(
        yield* decodeUpsertInput({
          id: "scheduled-task:busy-thread-once",
          title: "Check once",
          prompt: "Check once",
          enabled: true,
          schedule: {
            type: "once",
            runAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 60 })),
          },
          projectId,
          threadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      yield* service.runNow({ id: once.id });
      yield* TestClock.adjust("61 seconds");
      yield* runPoll(once.id);
      expect(yield* queuedOccurrencesOf(once.id)).toBe(2);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "idle polls still wake for tasks saved later, recorded due times, and beside far-future tasks",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const launched = yield* Deferred.make<string>();
      const serviceLayer = makeScheduledTaskServiceLayer({
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
          launch: (input) =>
            Deferred.succeed(launched, input.title).pipe(
              Effect.as(makeStubLaunchResult(ThreadId.make("thread-idle-poll"), input)),
            ),
        }),
      });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        // The first poll finds no tasks and remembers that nothing is due.
        yield* TestClock.adjust("6 seconds");
        // Its year-10000+ next run sorts first as text; it must not hide the task below.
        yield* service.upsert(
          yield* decodeUpsertInput({
            title: "Far future",
            prompt: "Review the open pull requests.",
            enabled: true,
            schedule: { type: "interval", everyMs: 3e14 },
            projectId: "project-idle-poll",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        const created = yield* service.upsert(
          yield* decodeUpsertInput({
            title: "Idle poll",
            prompt: "Review the open pull requests.",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId: "project-idle-poll",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        // This poll records the new task's due time; the later ones must still fire it.
        yield* TestClock.adjust("6 seconds");
        yield* TestClock.adjust("60 seconds");
        expect(yield* Deferred.await(launched)).toBe(created.task.title);
      }).pipe(Effect.provide(serviceLayer));
    }),
);

it.effect("a fixed-time slot missed while the server was off shows on the task", () =>
  Effect.gen(function* () {
    const at = (hour: number, minute = 0, day = 1) =>
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day, hour, minute, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    yield* TestClock.setTime(DateTime.toEpochMillis(at(8)));
    const launches = yield* Ref.make(0);
    const sql = yield* SqlClient.SqlClient;
    const withServer = <A, E>(
      effect: Effect.Effect<A, E, ScheduledTaskService.ScheduledTaskService>,
    ) =>
      effect.pipe(
        Effect.provide(
          Layer.fresh(
            makeScheduledTaskServiceLayer({
              sql,
              decorateLaunch: (real) => ({
                ...real,
                isNonGitProject: () => Effect.succeed(false),
                launch: (input) =>
                  Ref.update(launches, (count) => count + 1).pipe(
                    Effect.as(makeStubLaunchResult(ThreadId.make("thread-missed-slot"), input)),
                  ),
              }),
            }),
          ),
        ),
      );

    const taskId = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* decodeUpsertInput({
            title: "Morning bookkeeping",
            prompt: "Update yesterday's notes.",
            enabled: true,
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            projectId: "project-missed-slot",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        yield* service.runNow({ id: task.id });
        return task.id;
      }),
    );

    // The server is off across the 09:00 slot and comes back at 09:30.
    yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 30)));
    const [listed] = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("6 seconds");
        return (yield* service.list()).tasks;
      }),
    );

    expect(listed?.id).toBe(taskId);
    expect(yield* Ref.get(launches)).toBe(1);
    expect(listed?.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 2))));
    // The skipped slot must not read as the earlier manual run's clean success.
    expect({ status: listed?.lastRunStatus, error: listed?.lastRunError }).not.toEqual({
      status: "succeeded",
      error: null,
    });

    // Off again across the next slot, it comes back five minutes into the one after: that one runs.
    yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 5, 3)));
    const [later] = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("6 seconds");
        return (yield* service.list()).tasks;
      }),
    );

    expect(yield* Ref.get(launches)).toBe(2);
    expect(later?.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 4))));

    // It stops during that run and stays off across the next slot. Five minutes into the one
    // after, that one runs too.
    yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running'`;
    yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 5, 5)));
    const [recovered] = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("6 seconds");
        return (yield* service.list()).tasks;
      }),
    );

    expect(yield* Ref.get(launches)).toBe(3);
    expect(recovered?.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 6))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a fixed-time slot fires once when the wall clock steps back during its run", () =>
  Effect.gen(function* () {
    const slot = DateTime.makeZonedUnsafe(
      { year: 2026, month: 7, day: 1, hour: 9, minute: 0, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    const slotMs = DateTime.toEpochMillis(slot);
    yield* TestClock.setTime(slotMs - 60_000);
    const launches = yield* Ref.make(0);
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const sql = yield* SqlClient.SqlClient;
    const serviceLayer = makeScheduledTaskServiceLayer({
      sql,
      // Capture the poll pass so the test drives each tick directly.
      scheduler: {
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      },
      decorateLaunch: (real) => ({
        ...real,
        isNonGitProject: () => Effect.succeed(false),
        // The host clock drops 30 seconds while the launch is out, to before the slot.
        launch: (input) =>
          Ref.update(launches, (count) => count + 1).pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.flatMap((now) => TestClock.setTime(now - 30_000)),
            Effect.as(makeStubLaunchResult(ThreadId.make("thread-clock-step"), input)),
          ),
      }),
      // The fork holds a fire while the previous chat runs; a gone chat counts as finished.
      decorateThreadManagement: (real) => ({
        ...real,
        getThreadShell: () => Effect.succeed(null),
      }),
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* decodeUpsertInput({
          title: "Morning bookkeeping",
          prompt: "Update yesterday's notes.",
          enabled: true,
          schedule: { type: "fixed_time", timeOfDay: "09:00" },
          projectId: "project-clock-step",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );

      yield* TestClock.setTime(slotMs + 142);
      yield* Effect.flatten(Ref.get(runDueWork));
      // The clock reaches the slot a second time.
      yield* TestClock.setTime(slotMs + 3_000);
      yield* Effect.flatten(Ref.get(runDueWork));

      expect(yield* Ref.get(launches)).toBe(1);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(
        DateTime.formatIso(DateTime.toUtc(DateTime.add(slot, { days: 1 }))),
      );

      // Both tasks miss the next day's slots. Back at 09:00 the day after, the 08:55 task runs
      // first and the clock steps back during it: the missed 09:00 task waits for 09:00.
      yield* service.upsert(
        yield* decodeUpsertInput({
          title: "Standup notes",
          prompt: "Summarize yesterday's commits.",
          enabled: true,
          schedule: { type: "fixed_time", timeOfDay: "08:55" },
          projectId: "project-clock-step",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      const laterSlotMs = DateTime.toEpochMillis(DateTime.add(slot, { days: 2 }));
      yield* TestClock.setTime(laterSlotMs + 142);
      yield* Effect.flatten(Ref.get(runDueWork));
      yield* TestClock.setTime(laterSlotMs + 3_000);
      yield* Effect.flatten(Ref.get(runDueWork));

      expect(yield* Ref.get(launches)).toBe(3);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "holds a fresh-session occurrence while the previous one awaits its background work",
  () =>
    Effect.gen(function* () {
      const startIso = "2026-07-01T09:00:00.000Z";
      const startAt = DateTime.makeUnsafe(startIso);
      yield* TestClock.setTime(Date.parse(startIso));

      const taskId = ScheduledTaskId.make("scheduled-task:awaiting");
      const projectId = ProjectId.make("project-awaiting");
      const threadId = ThreadId.make("thread:awaiting");
      const previousRunId = RunId.make("run:previous");
      const previousMessageId = MessageId.make("message:previous");
      const providerThreadId = ProviderThreadId.make("provider-thread:previous");

      const sends = yield* Ref.make(0);
      const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const serviceLayer = makeScheduledTaskServiceLayer({
        scheduler: {
          register: (name, work) =>
            name !== "scheduled-tasks"
              ? Effect.void
              : Effect.context<Effect.Services<typeof work>>().pipe(
                  Effect.flatMap((context) =>
                    Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                  ),
                ),
        },
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
        }),
        decorateThreadManagement: (real) => ({
          ...real,
          sendToThread: (input) =>
            Ref.update(sends, (count) => count + 1).pipe(Effect.andThen(real.sendToThread(input))),
        }),
      });

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        // Seed the previous occurrence that ended its turn while awaiting a running background command.
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const claudeModel = { instanceId: claudeInstanceId, model: "claude-haiku-4-5" };
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:awaiting:thread"),
              type: "thread.created",
              threadId,
              occurredAt: startAt,
              payload: makeThread(threadId, startAt, {
                projectId,
                providerInstanceId: claudeInstanceId,
                modelSelection: claudeModel,
                activeProviderThreadId: providerThreadId,
              }),
            },
            {
              id: EventId.make("seed:awaiting:provider-thread"),
              type: "provider-thread.updated",
              threadId,
              occurredAt: startAt,
              payload: makeProviderThread(threadId, providerThreadId, startAt, {
                driver: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId: claudeInstanceId,
                status: "idle",
                pendingBackgroundTasks: [
                  {
                    kind: "command",
                    taskId: "bg-1",
                    runId: previousRunId,
                    awaited: true,
                  },
                ],
              }),
            },
            {
              id: EventId.make("seed:awaiting:run"),
              type: "run.created",
              threadId,
              occurredAt: startAt,
              payload: makeRun(threadId, previousRunId, startAt, {
                status: "completed",
                providerInstanceId: claudeInstanceId,
                modelSelection: claudeModel,
                providerThreadId,
                userMessageId: previousMessageId,
              }),
            },
            {
              id: EventId.make("seed:awaiting:message"),
              type: "message.updated",
              threadId,
              occurredAt: startAt,
              payload: makeMessage(threadId, previousMessageId, startAt, {
                runId: previousRunId,
                role: "user",
                text: "Run the check",
                scheduledTaskId: taskId,
              }),
            },
          ],
        });

        yield* service.upsert(
          yield* decodeUpsertInput({
            id: taskId,
            title: "Run the check",
            prompt: "Run the check",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId,
            threadId,
            threadMode: "fresh_session",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );

        yield* TestClock.adjust("61 seconds");
        yield* Effect.flatten(Ref.get(runDueWork));

        expect(yield* Ref.get(sends)).toBe(0);
      }).pipe(Effect.provide(serviceLayer));
    }),
);

interface ChatState {
  readonly settled: boolean;
  /** A settle time without the "settled" override. */
  readonly settledAtOnly?: boolean;
  readonly running: boolean;
  readonly lastActivityMs: number;
  readonly delegating?: boolean;
}

it.effect("a recurring new-chat task waits for its previous chat instead of stacking another", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const launched = yield* Ref.make<ReadonlyArray<string>>([]);
    const autoSettled = yield* Ref.make<ReadonlyArray<string>>([]);
    const chats = yield* Ref.make<ReadonlyMap<string, ChatState>>(new Map());
    const setChat = (threadId: string, state: ChatState) =>
      Ref.update(chats, (current) => new Map(current).set(threadId, state));
    const sql = yield* SqlClient.SqlClient;
    const serviceLayer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: {
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      },
      decorateLaunch: (real) => ({
        ...real,
        launch: (input) =>
          Effect.gen(function* () {
            const threadId = `thread:run-${(yield* Ref.get(launched)).length + 1}`;
            yield* Ref.update(launched, (ids) => [...ids, threadId]);
            yield* setChat(threadId, {
              settled: false,
              running: true,
              lastActivityMs: yield* Clock.currentTimeMillis,
            });
            return makeStubLaunchResult(ThreadId.make(threadId), input);
          }),
        isNonGitProject: () => Effect.succeed(false),
      }),
      decorateThreadManagement: (real) => ({
        ...real,
        getThreadShell: (threadId) =>
          Ref.get(chats).pipe(
            Effect.map((current) => {
              const chat = current.get(threadId);
              if (chat === undefined) return null;
              const lastActivity = DateTime.makeUnsafe(chat.lastActivityMs);
              return {
                projectId: "project-single-flight",
                deletedAt: null,
                archivedAt: null,
                settledOverride: chat.settled ? "settled" : null,
                settledAt: chat.settled || chat.settledAtOnly === true ? lastActivity : null,
                activeRunId: chat.running ? RunId.make(`run:${threadId}`) : null,
                latestUserMessageAt: lastActivity,
                latestRunRequestedAt: lastActivity,
                latestRunStartedAt: lastActivity,
                latestRunCompletedAt: chat.running ? null : lastActivity,
                updatedAt: lastActivity,
                pendingBackgroundTasks:
                  chat.delegating === true ? [{ taskId: "task:child", kind: "subagent" }] : [],
              } as never;
            }),
          ),
        getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
        dispatch: (command) =>
          (command.type === "thread.auto-settle"
            ? Ref.update(autoSettled, (ids) => [...ids, command.threadId])
            : Effect.void
          ).pipe(Effect.as({} as never)),
      }),
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeUpsertInput({
          title: "auto: Red deploys",
          prompt: "Watch the deploys.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
          projectId: "project-single-flight",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      const stored = service
        .list()
        .pipe(Effect.map(({ tasks }) => tasks.find((listed) => listed.id === task.id)));
      const pollAt = (iso: string) =>
        TestClock.setTime(Date.parse(iso)).pipe(
          Effect.andThen(Effect.flatten(Ref.get(runDueWork))),
        );

      yield* pollAt("2026-07-01T10:00:00.000Z");
      expect(yield* Ref.get(launched)).toEqual(["thread:run-1"]);

      // The first chat is still working when the next interval comes due.
      yield* pollAt("2026-07-01T11:00:00.000Z");
      expect(yield* Ref.get(launched)).toEqual(["thread:run-1"]);
      const waiting = yield* stored;
      expect(waiting?.lastRunError).toBe(
        "Waiting for the previous run to finish (chat thread:run-1). Settle or archive that chat to start the next run.",
      );
      expect(waiting?.nextRunAt).toBe("2026-07-01T11:10:00.000Z");

      // Rechecks while it works move the one waiting fire on instead of adding fires.
      yield* pollAt("2026-07-01T11:10:00.000Z");
      expect(yield* Ref.get(launched)).toEqual(["thread:run-1"]);
      expect((yield* stored)?.nextRunAt).toBe("2026-07-01T11:20:00.000Z");

      // Once its agent settles it, the next recheck starts the run.
      yield* setChat("thread:run-1", {
        settled: true,
        running: false,
        lastActivityMs: Date.parse("2026-07-01T11:15:00.000Z"),
      });
      yield* pollAt("2026-07-01T11:20:00.000Z");
      expect(yield* Ref.get(launched)).toEqual(["thread:run-1", "thread:run-2"]);
      const started = yield* stored;
      expect(started?.lastRunError).toBeNull();
      expect(started?.nextRunAt).toBe("2026-07-01T12:20:00.000Z");

      // An unsettled chat quiet for over three hours was forgotten, so it stops holding the task.
      yield* setChat("thread:run-2", {
        settled: false,
        running: false,
        lastActivityMs: Date.parse("2026-07-01T11:30:00.000Z"),
      });
      yield* pollAt("2026-07-01T12:20:00.000Z");
      yield* pollAt("2026-07-01T14:29:00.000Z");
      expect((yield* Ref.get(launched)).length).toBe(2);
      // A quiet root whose delegated child still works is still running.
      yield* setChat("thread:run-2", {
        settled: false,
        running: false,
        lastActivityMs: Date.parse("2026-07-01T11:30:00.000Z"),
        delegating: true,
      });
      yield* pollAt("2026-07-01T14:39:00.000Z");
      expect((yield* Ref.get(launched)).length).toBe(2);
      yield* setChat("thread:run-2", {
        settled: false,
        running: false,
        lastActivityMs: Date.parse("2026-07-01T11:30:00.000Z"),
      });
      yield* pollAt("2026-07-01T14:49:00.000Z");
      expect(yield* Ref.get(launched)).toEqual(["thread:run-1", "thread:run-2", "thread:run-3"]);
      // Its agent never settled it, so the fire that replaces it does.
      expect(yield* Ref.get(autoSettled)).toEqual(["thread:run-2"]);

      // Run now is an explicit request, so it starts even while the last chat works.
      yield* service.runNow({ id: task.id });
      expect((yield* Ref.get(launched)).length).toBe(4);

      // A settle time alone marks a chat settled, as elsewhere on the server, so it holds nothing.
      yield* setChat("thread:run-4", {
        settled: false,
        settledAtOnly: true,
        running: false,
        lastActivityMs: Date.parse("2026-07-01T15:30:00.000Z"),
      });
      yield* pollAt("2026-07-01T15:49:00.000Z");
      expect((yield* Ref.get(launched)).length).toBe(5);
      expect((yield* stored)?.lastRunError).toBeNull();
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a dispatch that never returns does not stop other due tasks", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const launched = yield* Ref.make<ReadonlyArray<string>>([]);
    const serviceLayer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        launch: (input) =>
          Ref.update(launched, (titles) => [...titles, input.title]).pipe(
            Effect.andThen(
              input.title === "Hangs"
                ? Effect.never
                : Effect.succeed(
                    makeStubLaunchResult(ThreadId.make(`thread-${input.title}`), input),
                  ),
            ),
          ),
        isNonGitProject: () => Effect.succeed(false),
      }),
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const upsert = (title: string) =>
        decodeUpsertInput({
          title,
          prompt: "Review the open pull requests.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: "project-hung-dispatch",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(Effect.flatMap(service.upsert));
      yield* upsert("Hangs");
      yield* TestClock.adjust("1 second");
      yield* upsert("Healthy");
      // Both are due within one tick; the first one's launch never returns.
      for (let minute = 0; minute < 5; minute++) yield* TestClock.adjust("61 seconds");
      expect(yield* Ref.get(launched)).toContain("Healthy");
    }).pipe(Effect.provide(serviceLayer));
  }),
);

it.effect("a task bound to an archived thread pauses on its next fire", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const archivedAt = yield* Ref.make<DateTime.Utc | null>(null);
    const sends = yield* Ref.make(0);
    const sql = yield* SqlClient.SqlClient;
    const serviceLayer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: {
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      },
      decorateThreadManagement: (real) => ({
        ...real,
        getThreadShell: () =>
          Ref.get(archivedAt).pipe(
            Effect.map(
              (at) =>
                ({
                  projectId: "project-archived-thread",
                  deletedAt: null,
                  archivedAt: at,
                }) as never,
            ),
          ),
        getThreadRecords: () => Effect.succeed({ runs: [] } as never),
        sendToThread: (input) =>
          Ref.update(sends, (count) => count + 1).pipe(
            Effect.andThen(
              Effect.fail(
                new ThreadManagementService.ThreadManagementThreadArchivedError({
                  threadId: input.threadId,
                }),
              ),
            ),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeUpsertInput({
          title: "Check deploys",
          prompt: "Check the deploys.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
          projectId: "project-archived-thread",
          threadId: "thread:archived-later",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      yield* Ref.set(archivedAt, DateTime.makeUnsafe("2026-07-01T09:30:00.000Z"));
      for (let hour = 0; hour < 3; hour++) {
        yield* TestClock.adjust("1 hour");
        yield* Effect.flatten(Ref.get(runDueWork));
      }

      expect(yield* Ref.get(sends)).toBe(1);
      const [paused] = (yield* service.list()).tasks;
      expect(paused).toMatchObject({
        enabled: false,
        nextRunAt: null,
        lastRunStatus: "failed",
        lastRunError:
          "Paused because its thread is archived. Unarchive it or pick another destination, then turn the task back on.",
        runCount: 1,
      });
      const resumed = yield* service.setEnabled({ id: task.id, enabled: true });
      expect(resumed.task.enabled).toBe(true);
      expect(resumed.task.nextRunAt).not.toBeNull();
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
