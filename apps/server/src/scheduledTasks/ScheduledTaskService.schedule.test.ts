import * as Scheduler from "../scheduling/Scheduler.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  MessageId,
  RunId,
  ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect("reports a created schedule task as a first use, and an edit as nothing", () =>
  Effect.gen(function* () {
    const milestones: Array<{ event: string; properties: unknown }> = [];
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(AnalyticsService.AnalyticsService)({
        enabled: true,
        sessionId: undefined,
        recordMilestone: (event, properties) =>
          Effect.sync(() => void milestones.push({ event, properties })),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* decodeUpsertInput({
        title: "Review",
        prompt: "Review the open pull requests.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: "project-first-use",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        creationSource: "mcp",
      });
      const created = yield* service.upsert(input);
      yield* service.upsert(
        yield* decodeUpsertInput({ ...input, id: created.task.id, title: "Edited" }),
      );
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
    expect(milestones).toEqual([
      {
        event: "app.first_scheduled_task_created",
        properties: { trigger: "schedule", via: "agent" },
      },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps one queued occurrence of a recurring task while its bound thread is busy", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    // The bound thread's own run never finishes, so every scheduled send lands
    // in its queue and stays there.
    const activeRun = {
      id: RunId.make("run:busy"),
      status: "running",
      userMessageId: MessageId.make("message:busy"),
    } as OrchestrationV2Run;
    const thread = yield* Ref.make<{
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
      readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
      readonly providerThreads: ReadonlyArray<never>;
    }>({ runs: [activeRun], messages: [], providerThreads: [] });
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const sql = yield* SqlClient.SqlClient;
    const outcomeDuringLookup = yield* Ref.make(false);
    const sentNow: Array<RunId> = [];
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      ManagedPolicy.layerTest(),
      // Capture the poll pass so the test drives each due interval directly.
      Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Ref.modify(thread, (current) => {
            const run = {
              id: RunId.make(`run:${input.messageId}`),
              status: "queued",
              userMessageId: input.messageId,
            } as OrchestrationV2Run;
            const message = {
              id: input.messageId,
              threadId: input.threadId,
              runId: run.id,
              role: "user",
              text: input.text,
              attachments: input.attachments,
              ...(input.scheduledTaskId === undefined
                ? {}
                : { scheduledTaskId: input.scheduledTaskId }),
            } as OrchestrationV2ConversationMessage;
            return [
              {
                delivery: "queued",
                run,
                message,
              } as ThreadManagementService.ThreadManagementSendResult,
              {
                ...current,
                runs: [...current.runs, run],
                messages: [...current.messages, message],
              },
            ];
          }),
        hasUnreadSteer: (_threadId, messageId) =>
          Effect.succeed(sentNow.includes(RunId.make(`run:${messageId}`))),
        steerQueuedRun: ({ queuedRunId }) => Effect.sync(() => sentNow.push(queuedRunId) > 0),
        getThreadRecords: (_id, fields) =>
          Effect.gen(function* () {
            if (
              fields.some((field) => field === "messages") &&
              (yield* Ref.get(outcomeDuringLookup))
            ) {
              yield* Ref.set(outcomeDuringLookup, false);
              yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed',
                last_run_error = 'Provider failed' WHERE task_id = 'scheduled-task:busy-thread'`;
            }
            return (yield* Ref.get(thread)) as never;
          }).pipe(Effect.orDie),
        getThreadShell: () =>
          Effect.succeed({
            projectId: "project-busy-thread",
            deletedAt: null,
            archivedAt: null,
          } as never),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* decodeUpsertInput({
        id: "scheduled-task:busy-thread",
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: "project-busy-thread",
        threadId: "thread:busy",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const { task } = yield* service.upsert(input);

      for (let interval = 0; interval < 3; interval++) {
        yield* TestClock.adjust("61 seconds");
        yield* Effect.flatten(Ref.get(runDueWork));
      }

      const queuedOccurrencesOf = (taskId: typeof task.id) =>
        Ref.get(thread).pipe(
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
      yield* Effect.flatten(Ref.get(runDueWork));
      expect(sentNow).toHaveLength(1);

      // Promotion removes the waiting run before the provider reads the message.
      const beforePromotion = yield* Ref.get(thread);
      yield* Ref.set(thread, { ...beforePromotion, runs: [activeRun] });
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      expect((yield* Ref.get(thread)).messages).toHaveLength(1);

      // The provider declines the steer and its message returns to a held queue.
      yield* service.upsert({ ...input, sendMode: "queue" });
      yield* Ref.set(thread, {
        ...beforePromotion,
        runs: beforePromotion.runs.map((run) =>
          run.status === "queued" ? { ...run, queueHeld: true } : run,
        ),
      });
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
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
      yield* Effect.flatten(Ref.get(runDueWork));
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
      yield* Ref.update(thread, (current) => ({
        ...current,
        runs: current.runs.map((run) =>
          run.status === "queued" ? ({ ...run, status: "running" } as OrchestrationV2Run) : run,
        ),
      }));
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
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
          projectId: "project-busy-thread",
          threadId: "thread:busy",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      yield* service.runNow({ id: once.id });
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      expect(yield* queuedOccurrencesOf(once.id)).toBe(2);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "idle polls still wake for tasks saved later, recorded due times, and beside far-future tasks",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const launched = yield* Deferred.make<string>();
      const layerDependencies = Layer.mergeAll(
        NodeCrypto.layer,
        Scheduler.layer,
        ManagedPolicy.layerTest(),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Deferred.succeed(launched, input.title).pipe(
              Effect.as({ threadId: "thread-idle-poll", resumed: false } as never),
            ),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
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
      }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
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
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: () =>
          Ref.update(launches, (count) => count + 1).pipe(
            Effect.as({ threadId: "thread-missed-slot", resumed: false } as never),
          ),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    const withServer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))),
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
    const sql = yield* SqlClient.SqlClient;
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

it.effect(
  "holds a fresh-session occurrence while the previous one awaits its background work",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const taskId = "scheduled-task:awaiting";
      // The previous occurrence ended its turn after registering a wait on a running command.
      const previousRun = {
        id: RunId.make("run:previous"),
        status: "completed",
        userMessageId: MessageId.make("message:previous"),
      } as OrchestrationV2Run;
      const records = {
        thread: { activeProviderThreadId: "provider-thread:previous" },
        runs: [previousRun],
        messages: [
          {
            id: previousRun.userMessageId,
            runId: previousRun.id,
            role: "user",
            text: "Run the check",
            scheduledTaskId: taskId,
          },
        ],
        providerThreads: [
          {
            id: "provider-thread:previous",
            status: "idle",
            pendingBackgroundTasks: [
              { kind: "command", taskId: "bg-1", runId: previousRun.id, awaited: true },
            ],
          },
        ],
        turnItems: [],
      };
      const sends = yield* Ref.make(0);
      const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const layerDependencies = Layer.mergeAll(
        NodeCrypto.layer,
        ManagedPolicy.layerTest(),
        Layer.mock(Scheduler.Scheduler)({
          register: (name, work) =>
            name !== "scheduled-tasks"
              ? Effect.void
              : Effect.context<Effect.Services<typeof work>>().pipe(
                  Effect.flatMap((context) =>
                    Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                  ),
                ),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          sendToThread: (input) =>
            Ref.update(sends, (count) => count + 1).pipe(
              Effect.as({
                delivery: "started",
                run: { id: RunId.make(`run:${input.messageId}`), status: "running" },
              } as ThreadManagementService.ThreadManagementSendResult),
            ),
          getThreadRecords: () => Effect.succeed(records as never),
          getThreadProjection: () => Effect.succeed(records as never),
          getThreadShell: () =>
            Effect.succeed({
              projectId: "project-awaiting",
              deletedAt: null,
              archivedAt: null,
            } as never),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.upsert(
          yield* decodeUpsertInput({
            id: taskId,
            title: "Run the check",
            prompt: "Run the check",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId: "project-awaiting",
            threadId: "thread:awaiting",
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
      }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a dispatch that never returns does not stop other due tasks", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const launched = yield* Ref.make<ReadonlyArray<string>>([]);
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Ref.update(launched, (titles) => [...titles, input.title]).pipe(
            Effect.andThen(
              input.title === "Hangs"
                ? Effect.never
                : Effect.succeed({ threadId: `thread-${input.title}`, resumed: false } as never),
            ),
          ),
        isNonGitProject: () => Effect.succeed(false),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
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
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
