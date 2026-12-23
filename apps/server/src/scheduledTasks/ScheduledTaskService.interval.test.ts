import { expect, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerActivation } from "../serverActivation.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

afterEach(() => vi.unstubAllEnvs());

const processRunOutput = (code: number): ProcessRunner.ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const failingLaunchLayer = makeScheduledTaskServiceLayer({
  decorateLaunch: (real) => ({
    ...real,
    launch: () => Effect.die("synthetic dispatch failure"),
    isNonGitProject: () => Effect.succeed(false),
  }),
});

const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const input = {
  commandId: "interval-duration",
  title: "Interval review",
  prompt: "Review the open pull requests.",
  enabled: true,
  projectId: "project-interval-duration",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
};

it.effect.each([
  {
    zone: "America/New_York",
    from: "2026-03-08T06:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-03-08T08:30:00.000Z",
  },
  {
    zone: "America/New_York",
    from: "2026-11-01T05:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-11-01T07:30:00.000Z",
  },
] as const)("persists elapsed interval $zone from $from", ({ zone, from, everyMs, expected }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", zone);
    yield* TestClock.setTime(Date.parse(from));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({ ...input, schedule: { type: "interval", everyMs } });
      const created = yield* service.upsert(decoded);
      expect(created.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);

      const paused = yield* service.setEnabled({ id: created.task.id, enabled: false });
      expect(paused.task.nextRunAt).toBeNull();
      const resumed = yield* service.setEnabled({ id: created.task.id, enabled: true });
      expect(resumed.task.nextRunAt).toBe(expected);

      // Exercise completion rescheduling without starting any provider process.
      const completed = yield* service.runNow({ id: created.task.id });
      expect(completed.task.lastRunStatus).toBe("failed");
      expect(completed.threadId).toBeNull();
      expect(completed.task.runCount).toBe(1);
      expect(completed.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);
    }).pipe(Effect.provide(failingLaunchLayer));
  }).pipe(
    // Keep the real scheduler parked while exercising finite service actions.
    Effect.provideService(ServerActivation, Effect.never),
  ),
);

it.effect("keeps an interval edited during Run now", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const layer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        launch: (request) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(makeStubLaunchResult(ThreadId.make("thread:manual-interval"), request)),
          ),
        isNonGitProject: () => Effect.succeed(false),
      }),
    });

    yield* TestClock.setTime(Date.parse("2026-07-01T12:00:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const original = yield* decodeInput({
        ...input,
        schedule: { type: "interval", everyMs: 10 * 60_000 },
      });
      const { task } = yield* service.upsert(original);
      yield* TestClock.adjust("10 seconds");
      const manual = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);

      yield* TestClock.adjust("1 minute");
      const edited = yield* service.upsert({
        ...original,
        id: task.id,
        schedule: { type: "interval", everyMs: 4 * 60_000 },
      });
      expect(edited.task.nextRunAt).toBe("2026-07-01T12:05:10.000Z");

      yield* TestClock.adjust("2 minutes");
      yield* Deferred.succeed(release, undefined);
      const completed = yield* Fiber.join(manual);
      expect(completed.task.lastRunStatus).toBe("succeeded");
      expect(completed.task.nextRunAt).toBe(edited.task.nextRunAt);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(edited.task.nextRunAt);

      // A regular manual run still starts a fresh interval when no schedule edit intervened.
      yield* TestClock.adjust("30 seconds");
      const unchanged = yield* service.runNow({ id: task.id });
      expect(unchanged.task.nextRunAt).toBe("2026-07-01T12:07:40.000Z");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provideService(ServerActivation, Effect.never)),
);

it.effect.each([
  { from: "2026-03-07T23:30:00.000Z", expected: "2026-03-08T13:00:00.000Z" },
  { from: "2026-10-31T23:30:00.000Z", expected: "2026-11-01T14:00:00.000Z" },
] as const)("keeps fixed-time schedules on the local calendar from $from", ({ from, expected }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", "America/New_York");
    yield* TestClock.setTime(Date.parse(from));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
      });
      const created = yield* service.upsert(decoded);
      expect(created.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);
    }).pipe(Effect.provide(failingLaunchLayer));
  }).pipe(Effect.provideService(ServerActivation, Effect.never)),
);

it.effect.each([
  {
    move: "west after the slot was stored",
    zones: ["Asia/Shanghai", "Asia/Bangkok"],
    times: ["2026-12-13T23:30:06.000Z", "2026-12-14T00:30:06.000Z"],
  },
  {
    move: "east before the slot",
    zones: ["Asia/Bangkok", "Asia/Shanghai"],
    times: ["2026-12-13T23:30:06.000Z"],
  },
] as const)("runs a weekly fixed-time task once when the zone moves $move", ({ zones, times }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", zones[0]);
    yield* TestClock.setTime(Date.parse("2026-12-13T23:00:00.000Z"));
    const launches = yield* Ref.make(0);
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* decodeInput({
          ...input,
          schedule: { type: "fixed_time", timeOfDay: "07:30", weekdays: [1] },
        }),
      );
      vi.stubEnv("TZ", zones[1]);
      for (const time of times) yield* TestClock.setTime(Date.parse(time));
      expect(yield* Ref.get(launches)).toBe(1);
    }).pipe(
      Effect.provide(
        makeScheduledTaskServiceLayer({
          decorateLaunch: (real) => ({
            ...real,
            isNonGitProject: () => Effect.succeed(false),
            launch: (launch) =>
              Ref.update(launches, (count) => count + 1).pipe(
                Effect.as(makeStubLaunchResult(ThreadId.make("thread-zone-move"), launch)),
              ),
          }),
        }),
      ),
    );
  }),
);

it.effect.each([
  {
    move: "far west before the slot",
    timeOfDay: "18:00",
    from: "2026-12-14T09:40:00.000Z",
    zones: ["Asia/Shanghai", "America/Chicago"],
    movedAt: "2026-12-14T09:45:00.000Z",
    until: "2026-12-15T00:01:00.000Z",
    launched: ["2026-12-15T00:00"],
  },
  {
    move: "far east before the slot",
    timeOfDay: "18:00",
    from: "2026-12-14T09:40:00.000Z",
    zones: ["America/Chicago", "Asia/Shanghai"],
    movedAt: "2026-12-14T09:45:00.000Z",
    until: "2026-12-15T00:01:00.000Z",
    launched: ["2026-12-14T10:00"],
  },
  {
    move: "far east past the slot",
    timeOfDay: "18:00",
    from: "2026-12-14T11:55:00.000Z",
    zones: ["America/Chicago", "Asia/Shanghai"],
    movedAt: "2026-12-14T12:00:00.000Z",
    until: "2026-12-15T10:01:00.000Z",
    launched: ["2026-12-15T10:00"],
  },
  {
    move: "west after the day's run",
    timeOfDay: "07:30",
    from: "2026-12-13T23:25:00.000Z",
    zones: ["Asia/Shanghai", "Asia/Bangkok"],
    movedAt: "2026-12-13T23:45:00.000Z",
    until: "2026-12-15T00:31:00.000Z",
    launched: ["2026-12-13T23:30", "2026-12-15T00:30"],
  },
] as const)(
  "runs a daily task once per calendar day when the zone moves $move",
  ({ timeOfDay, from, zones, movedAt, until, launched }) =>
    Effect.gen(function* () {
      vi.stubEnv("TZ", zones[0]);
      yield* TestClock.setTime(Date.parse(from));
      const launches = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.upsert(
          yield* decodeInput({ ...input, schedule: { type: "fixed_time", timeOfDay } }),
        );
        yield* TestClock.setTime(Date.parse(movedAt));
        vi.stubEnv("TZ", zones[1]);
        yield* TestClock.setTime(Date.parse(until));
        expect(yield* Ref.get(launches)).toEqual(launched);
      }).pipe(
        Effect.provide(
          makeScheduledTaskServiceLayer({
            decorateLaunch: (real) => ({
              ...real,
              isNonGitProject: () => Effect.succeed(false),
              launch: (launch) =>
                DateTime.now.pipe(
                  Effect.flatMap((now) =>
                    Ref.update(launches, (all) => [...all, DateTime.formatIso(now).slice(0, 16)]),
                  ),
                  Effect.as(makeStubLaunchResult(ThreadId.make("thread-zone-move"), launch)),
                ),
            }),
          }),
        ),
      );
    }),
);

// Each launch takes two minutes, so a manual run can start before the run time and end after it.
const slowLaunchLayer = makeScheduledTaskServiceLayer({
  decorateLaunch: (real) => ({
    ...real,
    launch: () => TestClock.adjust("2 minutes").pipe(Effect.andThen(Effect.die("synthetic"))),
    isNonGitProject: () => Effect.succeed(false),
  }),
});

it.effect("runs a one-time schedule once and rejects past times", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:59:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        schedule: { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
      });
      const created = yield* service.upsert(decoded);
      expect(created.task.schedule).toEqual({ type: "once", runAt: "2026-11-01T08:00:00.000Z" });
      expect(created.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");

      // A manual run that starts before the time keeps the scheduled run, even if it ends after.
      const early = yield* service.runNow({ id: created.task.id });
      expect(early.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");

      const due = yield* service.runNow({ id: created.task.id });
      expect(due.task.nextRunAt).toBeNull();
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBeNull();

      yield* service.setEnabled({ id: created.task.id, enabled: false });
      const resumed = yield* service
        .setEnabled({ id: created.task.id, enabled: true })
        .pipe(Effect.flip);
      expect(resumed.message).toBe("The run time has passed. Pick a time in the future.");

      const past = yield* service
        .upsert({ ...decoded, commandId: undefined, title: "Late" })
        .pipe(Effect.flip);
      expect(past.message).toBe("The run time has passed. Pick a time in the future.");
    }).pipe(Effect.provide(slowLaunchLayer));
  }).pipe(Effect.provideService(ServerActivation, Effect.never)),
);

it.effect("keeps a one-time task due when an edited-out gate skips the run", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const prompts = yield* Ref.make<ReadonlyArray<string>>([]);
    const gatedLayer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        launch: (request) =>
          Ref.update(prompts, (all) => [...all, request.initialMessage?.text ?? ""]).pipe(
            Effect.andThen(Effect.die("synthetic")),
          ),
        isNonGitProject: () => Effect.succeed(false),
      }),
      processRunner: {
        run: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as(processRunOutput(1)),
          ),
      },
    });
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const original = yield* decodeInput({
        ...input,
        gateScript: "test -f ready",
        workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
        schedule: { type: "once", runAt: "2026-11-01T08:01:00.000Z" },
      });
      const { task } = yield* service.upsert(original);
      yield* TestClock.adjust("66 seconds");
      yield* Deferred.await(started);
      const edited = yield* service.upsert({
        ...original,
        id: task.id,
        gateScript: null,
        prompt: "Updated",
      });
      expect(edited.task.nextRunAt).toBe(task.nextRunAt);
      yield* Deferred.succeed(finish, undefined);
      yield* TestClock.adjust("15 seconds");
      expect(yield* Ref.get(prompts)).toEqual(["Updated"]);
    }).pipe(Effect.provide(gatedLayer));
  }),
);

it.effect("starts a timed run only after its gate script exits 0", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const gateExit = yield* Ref.make(1);
    const gateCwds = yield* Queue.unbounded<string | undefined>();
    const launched = yield* Deferred.make<void>();
    const gatedLayer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        launch: () =>
          Deferred.succeed(launched, undefined).pipe(Effect.andThen(Effect.die("synthetic"))),
        isNonGitProject: () => Effect.succeed(false),
      }),
      processRunner: {
        run: ({ cwd }) =>
          Queue.offer(gateCwds, cwd).pipe(
            Effect.andThen(Ref.get(gateExit)),
            Effect.map(processRunOutput),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "test -f ready",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      yield* TestClock.adjust("66 seconds");
      expect(yield* Queue.take(gateCwds)).toBe("/repo");
      yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== task.nextRunAt),
        Stream.runHead,
      );
      expect(yield* Deferred.isDone(launched)).toBe(false);
      expect((yield* service.list()).tasks[0]?.lastRunStatus).toBe("never");

      yield* Ref.set(gateExit, 0);
      yield* TestClock.adjust("60 seconds");
      yield* Deferred.await(launched);
    }).pipe(Effect.provide(gatedLayer));
  }),
);

it.effect.each([
  { worktreePath: "/worktree", expected: "/worktree" },
  { worktreePath: null, expected: "/project" },
  { worktreePath: "/cleaned-up", expected: "/project" },
])(
  "checks a bound thread's gate script in $expected when its worktree is $worktreePath",
  ({ worktreePath, expected }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const gateCwds = yield* Queue.unbounded<string | undefined>();
      const gatedLayer = makeScheduledTaskServiceLayer({
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
        }),
        processRunner: {
          run: ({ cwd }) =>
            cwd === "/cleaned-up"
              ? Effect.fail(
                  new ProcessRunner.ProcessSpawnError({
                    command: "/bin/sh",
                    argumentCount: 2,
                    cwd,
                    cause: "ENOENT",
                  }),
                )
              : Queue.offer(gateCwds, cwd).pipe(Effect.as(processRunOutput(1))),
        },
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = DateTime.makeUnsafe("2026-11-01T08:00:00.000Z");
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: input.projectId,
          title: "Project",
          workspace_root: "/project",
          scripts_json: "[]",
          created_at: "2026-11-01T08:00:00.000Z",
          updated_at: "2026-11-01T08:00:00.000Z",
        })}`;
        const threadId = ThreadId.make("thread-gated");
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:thread-gated"),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: {
                id: threadId,
                projectId: ProjectId.make(input.projectId),
                title: "Gated thread",
                providerInstanceId: ProviderInstanceId.make("codex"),
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath,
                activeProviderThreadId: null,
                lineage: {
                  rootThreadId: threadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
                forkedFrom: null,
                createdBy: "user",
                creationSource: "web",
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
            },
          ],
        });
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.upsert(
          yield* decodeInput({
            ...input,
            threadId: "thread-gated",
            gateScript: "test -f ready",
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );
        yield* TestClock.adjust("66 seconds");
        expect(yield* Queue.take(gateCwds)).toBe(expected);
      }).pipe(Effect.provide(gatedLayer));
    }),
);

it.effect("a gate that fails after the clock steps back does not reopen its slot", () =>
  Effect.gen(function* () {
    const slot = DateTime.makeZonedUnsafe(
      { year: 2026, month: 7, day: 1, hour: 9, minute: 0, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    const slotMs = DateTime.toEpochMillis(slot);
    yield* TestClock.setTime(slotMs - 60_000);
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const gatedLayer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        isNonGitProject: () => Effect.succeed(false),
      }),
      // Capture the poll pass so the test drives the tick directly.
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
      // The host clock drops to before the slot while the gate runs.
      processRunner: {
        run: () => TestClock.setTime(slotMs - 30_000).pipe(Effect.as(processRunOutput(1))),
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "test -f ready",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "fixed_time", timeOfDay: "09:00" },
        }),
      );
      yield* TestClock.setTime(slotMs + 142);
      yield* Effect.flatten(Ref.get(runDueWork));
      yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks[0]?.updatedAt !== task.updatedAt),
        Stream.runHead,
      );
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(
        DateTime.formatIso(DateTime.toUtc(DateTime.add(slot, { days: 1 }))),
      );
    }).pipe(Effect.provide(gatedLayer));
  }),
);
