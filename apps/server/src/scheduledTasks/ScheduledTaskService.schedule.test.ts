import { expect, it, vi } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ScheduledTask,
  type ScheduledTaskError,
  ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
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

it.effect("runs a fixed-time slot missed during sleep once only when the task asks for it", () =>
  Effect.gen(function* () {
    const dueAt = DateTime.makeZonedUnsafe(
      { year: 2026, month: 7, day: 1, hour: 7, minute: 30, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    const dueIso = DateTime.formatIso(DateTime.toUtc(dueAt));
    const nextWeekIso = DateTime.formatIso(DateTime.toUtc(DateTime.add(dueAt, { days: 7 })));
    yield* TestClock.setTime(DateTime.toEpochMillis(dueAt) - 1_000);

    const launches = yield* Ref.make(0);
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const serviceLayer = makeScheduledTaskServiceLayer({
      // Capture the poll pass so the Mac can "sleep" through the slot.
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
        launch: (input) =>
          Ref.update(launches, (n) => n + 1).pipe(
            Effect.as(makeStubLaunchResult(ThreadId.make("thread-missed-run"), input)),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const save = (commandId: string, schedule: Record<string, unknown>) =>
        decodeUpsertInput({
          commandId,
          title: "Weekly review",
          prompt: "Review the open pull requests.",
          enabled: true,
          schedule: {
            type: "fixed_time",
            timeOfDay: "07:30",
            weekdays: [DateTime.toParts(dueAt).weekDay],
            ...schedule,
          },
          projectId: "project-missed-run",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(Effect.flatMap(service.upsert));

      const catchUp = yield* save("catch-up", { missedRun: "run_once" });
      // A client that predates missedRun re-saves without it.
      const resaved = yield* save("catch-up", {});
      expect(resaved.task.schedule).toMatchObject({ missedRun: "run_once" });
      expect(resaved.task.nextRunAt).toBe(dueIso);
      yield* save("skip", { missedRun: "run_once" });
      const skipped = yield* save("skip", { missedRun: "skip" });
      expect(skipped.task.schedule).toMatchObject({ missedRun: "skip" });

      // Asleep through the slot: the scheduler first polls two days later.
      yield* TestClock.setTime(DateTime.toEpochMillis(dueAt) + 2 * 24 * 60 * 60_000);
      yield* Effect.flatten(Ref.get(runDueWork));
      const byId = new Map((yield* service.list()).tasks.map((task) => [task.id, task]));

      expect(yield* Ref.get(launches)).toBe(1);
      expect(byId.get(catchUp.task.id)).toMatchObject({ runCount: 1, nextRunAt: nextWeekIso });
      expect(byId.get(skipped.task.id)).toMatchObject({ runCount: 0, nextRunAt: nextWeekIso });
    }).pipe(Effect.provide(serviceLayer));
  }),
);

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
      const createdFrom = { threadId: ThreadId.make("thread:scheduler") };
      const { task } = yield* service.upsert({ ...input, createdFrom });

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
      const { task: edited } = yield* service.upsert({ ...input, sendMode: "auto" });
      expect(edited.createdFrom).toEqual(createdFrom);
      yield* TestClock.adjust("61 seconds");
      // A finished turn that cannot be decoded does not stop the steer, because it is never read.
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, provider_thread_id, thread_id, node_id, ordinal, status, payload_json)
        VALUES ('provider-turn:old', 'provider-thread:old', ${threadId}, 'node:old', 0, 'completed', '{}')`;
      yield* runPoll();
      yield* sql`DELETE FROM orchestration_v2_projection_provider_turns
        WHERE provider_turn_id = 'provider-turn:old'`;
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

    // The slot was saved an hour's zone to the east, so its 09:00 is 08:00 here. The day still
    // gets one run, at 09:00 here.
    yield* sql`UPDATE scheduled_tasks SET next_run_at = ${DateTime.formatIso(DateTime.toUtc(at(8, 0, 6)))}`;
    const pollAt = (time: DateTime.Zoned) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(time));
        return yield* withServer(
          Effect.gen(function* () {
            const service = yield* ScheduledTaskService.ScheduledTaskService;
            yield* TestClock.adjust("6 seconds");
            return (yield* service.list()).tasks[0]?.nextRunAt;
          }),
        );
      });
    expect(yield* pollAt(at(8, 0, 6))).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 6))));
    expect(yield* Ref.get(launches)).toBe(3);
    expect(yield* pollAt(at(9, 0, 6))).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 7))));
    expect(yield* Ref.get(launches)).toBe(4);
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

const withClockPolls = <A, E, R>(
  schedule: ScheduledTaskUpsertInput["schedule"],
  use: (
    pollAt: (time: string) => Effect.Effect<number, ScheduledTaskError>,
    task: Effect.Effect<ScheduledTask | undefined, ScheduledTaskError>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const launches = yield* Ref.make(0);
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const serviceLayer = makeScheduledTaskServiceLayer({
      // Capture the poll pass: a jump of the test clock would poll at every tick in between.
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
        launch: (input) =>
          Ref.update(launches, (count) => count + 1).pipe(
            Effect.as(makeStubLaunchResult(ThreadId.make("thread-clock"), input)),
          ),
      }),
    });
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* decodeUpsertInput({
          title: "Recurring",
          prompt: "Check progress",
          enabled: true,
          schedule,
          projectId: "project-clock",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      return yield* use(
        (time) =>
          TestClock.setTime(Date.parse(time)).pipe(
            Effect.andThen(Effect.flatten(Ref.get(runDueWork))),
            Effect.andThen(service.list()),
            Effect.andThen(Ref.get(launches)),
          ),
        service.list().pipe(Effect.map(({ tasks }) => tasks[0])),
      );
    }).pipe(Effect.provide(serviceLayer));
  });

it.effect("a recurring task keeps running after the clock was briefly ahead", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T10:00:00.000Z"));
    yield* withClockPolls({ type: "interval", everyMs: 300_000 }, (pollAt) =>
      Effect.gen(function* () {
        expect(yield* pollAt("2026-07-02T10:00:00.000Z")).toBe(1);
        // The clock is right again, and an hour passes.
        yield* pollAt("2026-07-01T10:01:00.000Z");
        expect(yield* pollAt("2026-07-01T11:01:00.000Z")).toBeGreaterThan(1);
      }),
    );
  }),
);

it.effect.each([
  { schedule: { type: "fixed_time", timeOfDay: "09:00" }, back: "2026-07-01T09:06:00.000Z" },
  { schedule: { type: "fixed_time", timeOfDay: "09:00" }, back: "2026-07-01T14:00:00.000Z" },
  { schedule: { type: "interval", everyMs: 86_400_000 }, back: "2026-07-01T14:00:00.000Z" },
] as const)("a clock briefly behind does not repeat a $schedule.type run at $back", (row) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", "UTC");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    yield* TestClock.setTime(Date.parse("2026-06-30T09:00:00.000Z"));
    yield* withClockPolls(row.schedule, (pollAt, task) =>
      Effect.gen(function* () {
        expect(yield* pollAt("2026-07-01T09:00:02.000Z")).toBe(1);
        const ran = yield* task;
        yield* pollAt("2026-06-30T09:06:00.000Z");
        expect(yield* pollAt(row.back)).toBe(1);
        expect(yield* task).toMatchObject({
          nextRunAt: ran?.nextRunAt,
          lastRunStatus: ran?.lastRunStatus,
        });
      }),
    );
  }),
);
