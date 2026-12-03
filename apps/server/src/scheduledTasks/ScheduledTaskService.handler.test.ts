import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskError,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const id = ScheduledTaskId.make("scheduled-task:brief");
const projectId = ProjectId.make("project:brief");
const launchedThread = ThreadId.make("thread:launched");
const handledThread = ThreadId.make("thread:handled");
const boundThread = ThreadId.make("thread:bound");
const queuedMessageId = MessageId.make("message:queued-brief");

const localTime = (day: number, hour: number) =>
  DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 7, day, hour, minute: 0, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    ),
  );
const iso = (timestamp: number) => DateTime.formatIso(DateTime.makeUnsafe(timestamp));
const dueAt = localTime(1, 9);
const tenMinutes = 600_000;
const threeHours = 10_800_000;

const taskInput = {
  id,
  title: "Morning brief",
  prompt: "Summarize yesterday's notes.",
  enabled: true,
  schedule: { type: "fixed_time", timeOfDay: "09:00" },
  projectId,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
} as const satisfies ScheduledTaskUpsertInput;

const withTask = <A, E, R>(
  test: (fixture: {
    readonly service: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly activateAt: (time: number) => Effect.Effect<void>;
    readonly deliveries: Effect.Effect<{ readonly launches: number; readonly sends: number }>;
  }) => Effect.Effect<A, E, R>,
  input: ScheduledTaskUpsertInput = taskInput,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(localTime(1, 8));
    const launches = yield* Ref.make(0);
    const sends = yield* Ref.make(0);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Scheduler.layer,
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Ref.update(launches, (count) => count + 1).pipe(
                Effect.as({ threadId: launchedThread, resumed: false } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({ projectId, deletedAt: null, archivedAt: null } as never),
            sendToThread: () =>
              Ref.update(sends, (count) => count + 1).pipe(Effect.as({} as never)),
            getThreadRecords: () =>
              Effect.succeed({
                runs: [{ status: "queued", userMessageId: queuedMessageId, queueHeld: true }],
                messages: [{ id: queuedMessageId, scheduledTaskId: id }],
              } as never),
            getProjectThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(input);
    }).pipe(Effect.provide(layer));

    const activation = yield* Deferred.make<void>();
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      return yield* test({
        service,
        activateAt: (time) =>
          TestClock.setTime(time).pipe(
            Effect.andThen(Deferred.succeed(activation, undefined)),
            Effect.asVoid,
          ),
        deliveries: Effect.all({ launches: Ref.get(launches), sends: Ref.get(sends) }),
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(ServerActivation, Deferred.await(activation)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const noDeliveries = { launches: 0, sends: 0 };
const handlerSuccess = () => Effect.succeed({ threadId: handledThread });
const handlerErrorMessage = "The briefing source is unavailable.";

const settledTask = (service: ScheduledTaskService.ScheduledTaskService["Service"]) =>
  service.subscribeList().pipe(
    Stream.map(({ tasks }) => tasks.find((task) => task.id === id)),
    Stream.filter(
      (task) => task?.lastRunStatus === "succeeded" || task?.lastRunStatus === "failed",
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

it.effect.each([
  { name: "at the slot without a bound thread", delay: 0, trigger: "scheduled", threadId: null },
  {
    name: "at the slot behind a held thread occurrence",
    delay: 0,
    trigger: "scheduled",
    threadId: boundThread,
  },
  { name: "at the grace limit", delay: tenMinutes, trigger: "scheduled", threadId: boundThread },
  {
    name: "one millisecond beyond grace",
    delay: tenMinutes + 1,
    trigger: "missed",
    threadId: boundThread,
  },
  { name: "three hours late", delay: threeHours, trigger: "missed", threadId: null },
])("dispatches a task's handler once $name", ({ delay, trigger, threadId }) =>
  withTask(
    ({ service, activateAt, deliveries }) =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<
          Array<{ id: string; threadId: string | null; trigger: string }>
        >([]);
        yield* service.registerRunHandler(id, ({ task, trigger }) =>
          Ref.update(calls, (all) => [
            ...all,
            { id: task.id, threadId: task.threadId, trigger },
          ]).pipe(Effect.andThen(handlerSuccess())),
        );
        yield* activateAt(dueAt + delay);
        const recorded = yield* settledTask(service);
        yield* TestClock.adjust("10 seconds");

        expect(yield* Ref.get(calls)).toEqual([{ id, threadId, trigger }]);
        expect(yield* deliveries).toEqual(noDeliveries);
        expect(recorded).toMatchObject({
          lastRunAt: iso(dueAt + delay),
          lastRunStatus: "succeeded",
          lastRunError: null,
          runCount: 1,
          nextRunAt: iso(localTime(2, 9)),
          threadId,
        });
      }),
    { ...taskInput, threadId },
  ),
);

it.effect.each([
  { name: "on time", runAt: dueAt, trigger: "scheduled" },
  { name: "after a restart", runAt: localTime(2, 12), trigger: "missed" },
])("records failure $name and advances to the next eligible weekday", ({ runAt, trigger }) =>
  withTask(
    ({ service, activateAt, deliveries }) =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<string[]>([]);
        yield* service.registerRunHandler(id, ({ trigger }) =>
          Ref.update(calls, (all) => [...all, trigger]).pipe(
            Effect.andThen(
              Effect.fail(new ScheduledTaskError({ taskId: id, message: handlerErrorMessage })),
            ),
          ),
        );
        yield* activateAt(runAt);
        const recorded = yield* settledTask(service);
        yield* TestClock.adjust("10 seconds");

        expect(yield* Ref.get(calls)).toEqual([trigger]);
        expect(yield* deliveries).toEqual(noDeliveries);
        expect(recorded).toMatchObject({
          lastRunAt: iso(runAt),
          lastRunStatus: "failed",
          lastRunError: handlerErrorMessage,
          runCount: 1,
          nextRunAt: iso(localTime(3, 9)),
        });
      }),
    { ...taskInput, schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [3, 5] } },
  ),
);

it.effect.each([
  { delay: tenMinutes + 1, threadId: null },
  { delay: threeHours, threadId: boundThread },
])("records a miss without a matching handler at $delay ms late", ({ delay, threadId }) =>
  withTask(
    ({ service, activateAt, deliveries }) =>
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        yield* service.registerRunHandler(ScheduledTaskId.make("scheduled-task:other"), () =>
          Ref.update(calls, (count) => count + 1).pipe(Effect.andThen(handlerSuccess())),
        );
        yield* activateAt(dueAt + delay);
        const recorded = yield* settledTask(service);

        expect(yield* Ref.get(calls)).toBe(0);
        expect(yield* deliveries).toEqual(noDeliveries);
        expect(recorded).toMatchObject({
          lastRunAt: null,
          lastRunStatus: "failed",
          lastRunError: "Missed a scheduled run because the server was not running at that time.",
          runCount: 0,
          nextRunAt: iso(localTime(2, 9)),
          threadId,
        });
      }),
    { ...taskInput, threadId },
  ),
);

it.effect.each([
  { delay: tenMinutes, trigger: "scheduled" },
  { delay: tenMinutes + 1, trigger: "missed" },
])("classifies a handler run after the scheduler was busy for $delay ms", ({ delay, trigger }) =>
  withTask(({ service, activateAt, deliveries }) =>
    Effect.gen(function* () {
      const earlierId = ScheduledTaskId.make("scheduled-task:earlier");
      const startedEarlier = yield* Deferred.make<void>();
      const finishEarlier = yield* Deferred.make<void>();
      const calls = yield* Ref.make<string[]>([]);
      yield* service.upsert({
        ...taskInput,
        id: earlierId,
        schedule: { type: "fixed_time", timeOfDay: "08:59" },
      });
      yield* service.registerRunHandler(earlierId, () =>
        Deferred.succeed(startedEarlier, undefined).pipe(
          Effect.andThen(Deferred.await(finishEarlier)),
          Effect.andThen(handlerSuccess()),
        ),
      );
      yield* service.registerRunHandler(id, ({ trigger }) =>
        Ref.update(calls, (all) => [...all, trigger]).pipe(Effect.andThen(handlerSuccess())),
      );

      yield* activateAt(dueAt);
      yield* Deferred.await(startedEarlier);
      yield* TestClock.setTime(dueAt + delay);
      expect(yield* Ref.get(calls)).toEqual([]);
      yield* Deferred.succeed(finishEarlier, undefined);
      const recorded = yield* settledTask(service);

      expect(yield* Ref.get(calls)).toEqual([trigger]);
      expect(yield* deliveries).toEqual(noDeliveries);
      expect(recorded).toMatchObject({
        lastRunAt: iso(dueAt + delay),
        lastRunStatus: "succeeded",
        lastRunError: null,
        runCount: 1,
        nextRunAt: iso(localTime(2, 9)),
      });
    }),
  ),
);

it.effect("a due task launches normally after its handler's scope closes", () =>
  withTask(({ service, activateAt, deliveries }) =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      yield* Effect.scoped(
        service.registerRunHandler(id, () =>
          Ref.update(calls, (count) => count + 1).pipe(Effect.andThen(handlerSuccess())),
        ),
      );
      yield* activateAt(dueAt + tenMinutes);
      expect(yield* settledTask(service)).toMatchObject({
        lastRunStatus: "succeeded",
        runCount: 1,
      });
      expect(yield* Ref.get(calls)).toBe(0);
      expect(yield* deliveries).toEqual({ launches: 1, sends: 0 });
    }),
  ),
);

it.effect("a manual run returns the handler's thread and rejects an overlapping manual run", () =>
  withTask(({ service, deliveries }) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<string>();
      const release = yield* Deferred.make<void>();
      const calls = yield* Ref.make(0);
      yield* service.registerRunHandler(id, ({ trigger }) =>
        Ref.update(calls, (count) => count + 1).pipe(
          Effect.andThen(Deferred.succeed(started, trigger)),
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(handlerSuccess()),
        ),
      );
      const run = yield* Effect.forkChild(service.runNow({ id }));
      expect(yield* Deferred.await(started)).toBe("manual");
      expect((yield* service.list()).tasks).toMatchObject([
        {
          lastRunAt: iso(localTime(1, 8)),
          lastRunStatus: "running",
          lastRunError: null,
          runCount: 0,
        },
      ]);
      expect((yield* service.runNow({ id }).pipe(Effect.flip)).message).toBe(
        "Schedule task is already running.",
      );
      yield* Deferred.succeed(release, undefined);

      expect(yield* Fiber.join(run)).toMatchObject({
        threadId: handledThread,
        task: {
          threadId: null,
          lastRunStatus: "succeeded",
          lastRunError: null,
          runCount: 1,
          nextRunAt: iso(dueAt),
        },
      });
      expect(yield* Ref.get(calls)).toBe(1);
      expect(yield* deliveries).toEqual(noDeliveries);
    }),
  ),
);

it.effect("a manual handler failure returns no thread and records the handler's message", () =>
  withTask(({ service, deliveries }) =>
    Effect.gen(function* () {
      yield* service.registerRunHandler(id, () =>
        Effect.fail(new ScheduledTaskError({ message: handlerErrorMessage })),
      );
      expect(yield* service.runNow({ id })).toMatchObject({
        threadId: null,
        task: {
          lastRunAt: iso(localTime(1, 8)),
          lastRunStatus: "failed",
          lastRunError: handlerErrorMessage,
          runCount: 1,
          nextRunAt: iso(dueAt),
        },
      });
      expect(yield* deliveries).toEqual(noDeliveries);
    }),
  ),
);

it.effect("runNow stays manual when the task's fixed-time slot is overdue", () =>
  withTask(({ service, deliveries }) =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<string[]>([]);
      yield* service.registerRunHandler(id, ({ trigger }) =>
        Ref.update(calls, (all) => [...all, trigger]).pipe(Effect.andThen(handlerSuccess())),
      );
      yield* TestClock.setTime(dueAt + threeHours);

      expect(yield* service.runNow({ id })).toMatchObject({
        threadId: handledThread,
        task: {
          lastRunAt: iso(dueAt + threeHours),
          lastRunStatus: "succeeded",
          lastRunError: null,
          runCount: 1,
          nextRunAt: iso(localTime(2, 9)),
        },
      });
      expect(yield* Ref.get(calls)).toEqual(["manual"]);
      expect(yield* deliveries).toEqual(noDeliveries);
    }),
  ),
);

it.effect.each(["paused", "deleted", "not due"] as const)("keeps a %s task idle", (state) =>
  withTask(({ service, activateAt, deliveries }) =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      yield* service.registerRunHandler(id, () =>
        Ref.update(calls, (count) => count + 1).pipe(Effect.andThen(handlerSuccess())),
      );
      if (state === "paused") yield* service.setEnabled({ id, enabled: false });
      if (state === "deleted") yield* service.delete({ id });
      yield* activateAt(state === "not due" ? dueAt - 10_001 : dueAt + threeHours);
      yield* TestClock.adjust("10 seconds");

      expect(yield* Ref.get(calls)).toBe(0);
      expect(yield* deliveries).toEqual(noDeliveries);
      if (state === "deleted") {
        expect((yield* service.list()).tasks).toEqual([]);
        expect((yield* service.runNow({ id }).pipe(Effect.flip)).message).toBe(
          "Schedule task not found.",
        );
      } else {
        expect((yield* service.list()).tasks).toMatchObject([
          {
            lastRunStatus: "never",
            lastRunAt: null,
            lastRunError: null,
            runCount: 0,
            nextRunAt: state === "paused" ? null : iso(dueAt),
          },
        ]);
      }
    }),
  ),
);

it.effect.each(["first", "second"] as const)(
  "closing the %s registration only removes its own handler",
  (closesFirst) =>
    withTask(({ service, deliveries }) =>
      Effect.gen(function* () {
        const kept = yield* Effect.scope;
        const originalThread = ThreadId.make("thread:original-handler");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const closing = yield* Effect.scope;
            const first = closesFirst === "first" ? closing : kept;
            const second = closesFirst === "first" ? kept : closing;
            yield* service
              .registerRunHandler(id, () => Effect.succeed({ threadId: originalThread }))
              .pipe(Scope.provide(first));
            yield* service.registerRunHandler(id, handlerSuccess).pipe(Scope.provide(second));

            expect((yield* service.runNow({ id })).threadId).toBe(handledThread);
          }),
        );

        expect((yield* service.runNow({ id })).threadId).toBe(
          closesFirst === "first" ? handledThread : launchedThread,
        );
        expect(yield* deliveries).toEqual({ launches: closesFirst === "first" ? 0 : 1, sends: 0 });
      }),
    ),
);

it.effect("closing an older registration leaves a newer registration of the same callback", () =>
  withTask(({ service, deliveries }) =>
    Effect.gen(function* () {
      const outer = yield* Effect.scope;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* service.registerRunHandler(id, handlerSuccess);
          yield* service.registerRunHandler(id, handlerSuccess).pipe(Scope.provide(outer));
        }),
      );

      expect((yield* service.runNow({ id })).threadId).toBe(handledThread);
      expect(yield* deliveries).toEqual(noDeliveries);
    }),
  ),
);
