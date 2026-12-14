import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, expect, it } from "@effect/vitest";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RunConditionCheck from "./RunConditionCheck.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import { layerSharedTaskDependencies } from "./sharedTaskTestLayers.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const NOW = Date.parse("2026-12-14T09:00:00.000Z");
const PROJECT = {
  id: "project-fleet-pause",
  title: "Fleet",
  workspaceRoot: "/work/fleet",
  canonicalKey: "github.com/acme/fleet",
};

const taskInput = (id: string, overrides: Record<string, unknown> = {}) =>
  decodeUpsertInput({
    id,
    title: id,
    prompt: "Back up the research notes.",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: PROJECT.id,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    ...overrides,
  });

type Service = ScheduledTaskService.ScheduledTaskService["Service"];

/**
 * The service with its scheduler pass taken by hand. Each launch is counted, then waits for
 * `launchGate` when one is set, then fails, so a run settles without a provider process.
 */
const withService = <A, E>(
  body: (input: {
    readonly service: Service;
    readonly sql: SqlClient.SqlClient;
    readonly poll: Effect.Effect<void>;
    readonly launches: Ref.Ref<number>;
  }) => Effect.Effect<A, E>,
  options: {
    readonly launchGate?: {
      readonly started: Deferred.Deferred<void>;
      readonly finish: Deferred.Deferred<void>;
    };
    readonly runConditionCheck?: Layer.Layer<RunConditionCheck.RunConditionCheck>;
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const launches = yield* Ref.make(0);
    const workers = new Map<string, Effect.Effect<void>>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, {
            register: <E2, R>(name: string, work: Effect.Effect<void, E2, R>) =>
              Effect.gen(function* () {
                const context = yield* Effect.context<R>();
                workers.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
              }),
          }),
          ServerSettings.layerTest(),
          MemoryAdmission.layerTest(),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: () => Effect.succeed(false),
            launch: () =>
              Effect.gen(function* () {
                yield* Ref.update(launches, (n) => n + 1);
                if (options.launchGate !== undefined) {
                  yield* Deferred.succeed(options.launchGate.started, undefined);
                  yield* Deferred.await(options.launchGate.finish);
                }
                return yield* Effect.die("synthetic dispatch failure");
              }),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          layerSharedTaskDependencies([PROJECT], undefined, options.runConditionCheck),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      return yield* body({
        service,
        sql,
        poll: Effect.suspend(() => workers.get("scheduled-tasks")!),
        launches,
      });
    }).pipe(Effect.provide(Layer.fresh(layer)));
  });

const inMemory = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    return yield* effect;
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const taskOf = (service: Service, id: string) =>
  service.list().pipe(
    Effect.map(({ tasks }) => {
      const task = tasks.find((candidate) => candidate.id === id);
      assert(task !== undefined, `task ${id} is listed`);
      return task;
    }),
  );

it.effect("a run that finishes during a fleet pause leaves its task on after the resume", () =>
  inMemory(
    Effect.gen(function* () {
      const launchGate = {
        started: yield* Deferred.make<void>(),
        finish: yield* Deferred.make<void>(),
      };
      yield* withService(
        ({ service, poll }) =>
          Effect.gen(function* () {
            const created = (yield* service.upsert(
              yield* taskInput("scheduled-task:delivery"),
              ScheduledTaskService.CHANGED_IN_APP,
            )).task;
            yield* TestClock.adjust("1 minute");
            const pass = yield* Effect.forkChild(poll, { startImmediately: true });
            yield* Deferred.await(launchGate.started);

            yield* service.holdFleetPause({ pauseId: "pause-1", held: true });
            // The run's bookkeeping writes the row while the pause holds it.
            yield* TestClock.adjust("1 minute");
            yield* Deferred.succeed(launchGate.finish, undefined);
            yield* Fiber.join(pass);
            const finished = yield* taskOf(service, created.id);
            yield* service.holdFleetPause({ pauseId: "pause-1", held: false });

            const resumed = yield* taskOf(service, created.id);
            expect({
              enabled: resumed.enabled,
              revision: resumed.revision,
              changedBy: resumed.changedBy,
              runCount: resumed.runCount,
            }).toEqual({
              enabled: true,
              revision: created.revision,
              changedBy: created.changedBy,
              runCount: 1,
            });
            expect(resumed).toEqual(finished);
          }),
        { launchGate },
      );
    }),
  ),
);

it.effect(
  "a fleet pause leaves a shared task's revision alone, so exempt machines keep it on",
  () =>
    inMemory(
      withService(({ service }) =>
        Effect.gen(function* () {
          const created = (yield* service.upsert(
            yield* taskInput("scheduled-task:shared", { shared: { excludedEnvironmentIds: [] } }),
            ScheduledTaskService.CHANGED_IN_APP,
          )).task;
          assert(created.shared != null, "the task is shared");
          const before = yield* taskOf(service, created.id);
          yield* TestClock.adjust("1 second");

          yield* service.holdFleetPause({ pauseId: "pause-1", held: true });
          const held = yield* taskOf(service, created.id);
          yield* TestClock.adjust("1 second");
          yield* service.holdFleetPause({ pauseId: "pause-1", held: false });
          const released = yield* taskOf(service, created.id);

          expect([held, released]).toEqual([before, before]);
        }),
      ),
    ),
);

it.effect("a one-time task whose time passes during a fleet pause runs after the resume", () =>
  inMemory(
    withService(({ service, poll, launches }) =>
      Effect.gen(function* () {
        const created = (yield* service.upsert(
          yield* taskInput("scheduled-task:once", {
            schedule: { type: "once", runAt: "2026-12-14T09:02:00.000Z" },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        )).task;
        yield* service.holdFleetPause({ pauseId: "pause-1", held: true });
        yield* TestClock.adjust("5 minutes");
        yield* poll;
        expect(yield* Ref.get(launches)).toBe(0);

        yield* service.holdFleetPause({ pauseId: "pause-1", held: false });
        yield* poll;

        const ran = yield* taskOf(service, created.id);
        expect({
          launches: yield* Ref.get(launches),
          enabled: ran.enabled,
          runCount: ran.runCount,
          scheduledFor: ran.lastRunScheduledFor,
        }).toEqual({
          launches: 1,
          enabled: true,
          runCount: 1,
          scheduledFor: "2026-12-14T09:02:00.000Z",
        });
      }),
    ),
  ),
);

it.effect("a run condition that answers during a fleet pause leaves its occurrence due", () =>
  inMemory(
    Effect.gen(function* () {
      const checkStarted = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const checks = yield* Ref.make(0);
      const noWork = {
        outcome: "skip",
        failure: null,
        exitCode: 10,
        detail: "Nothing new",
      } as const;
      // The first check answers only once the test lets it, by then under a pause.
      const runConditionCheck = Layer.mock(RunConditionCheck.RunConditionCheck)({
        run: () =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(checks, (count) => count + 1)) === 0) {
              yield* Deferred.succeed(checkStarted, undefined);
              yield* Deferred.await(answer);
            }
            return noWork;
          }),
      });
      yield* withService(
        ({ service, poll }) =>
          Effect.gen(function* () {
            const created = (yield* service.upsert(
              yield* taskInput("scheduled-task:checked", {
                runCondition: { command: "node ~/check.mjs" },
              }),
              ScheduledTaskService.CHANGED_IN_APP,
            )).task;
            const checkEndedWith = (scheduled: (nextRunAt: string | null) => boolean) =>
              service.subscribeList().pipe(
                Stream.filter(({ tasks }) =>
                  tasks.some(
                    (entry) =>
                      entry.id === created.id &&
                      entry.runCheckStartedAt == null &&
                      scheduled(entry.nextRunAt),
                  ),
                ),
                Stream.runHead,
              );
            const occurrence = Effect.gen(function* () {
              const task = yield* taskOf(service, created.id);
              const { runs } = yield* service.listRuns({ id: created.id });
              return {
                nextRunAt: task.nextRunAt,
                runs: runs.map((run) => ({ outcome: run.outcome, scheduledFor: run.scheduledFor })),
              };
            });
            yield* TestClock.adjust("1 minute");
            yield* poll;
            yield* Deferred.await(checkStarted);

            yield* service.holdFleetPause({ pauseId: "pause-1", held: true });
            yield* Deferred.succeed(answer, undefined);
            yield* checkEndedWith(() => true);
            const whileHeld = yield* occurrence;
            yield* service.holdFleetPause({ pauseId: "pause-1", held: false });
            yield* poll;
            yield* checkEndedWith((nextRunAt) => nextRunAt !== created.nextRunAt);

            expect({
              whileHeld,
              released: yield* occurrence,
              checks: yield* Ref.get(checks),
            }).toEqual({
              whileHeld: { nextRunAt: "2026-12-14T09:01:00.000Z", runs: [] },
              released: {
                nextRunAt: "2026-12-14T09:02:00.000Z",
                runs: [{ outcome: "skipped", scheduledFor: "2026-12-14T09:01:00.000Z" }],
              },
              checks: 2,
            });
          }),
        { runConditionCheck },
      );
    }),
  ),
);

it.effect(
  "a pause held by the old release turns its tasks back on at its release, not before",
  () =>
    inMemory(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const pausedAt = "2026-12-14T09:00:30.000Z";
        const pauseChanger = JSON.stringify({
          kind: "mcp",
          threadId: null,
          client: "fleet pause",
          at: pausedAt,
        });
        const marked = [
          "scheduled-task:a",
          "scheduled-task:ran",
          "scheduled-task:user-off",
          "scheduled-task:shared",
          "scheduled-task:once-passed",
          "scheduled-task:once-during",
        ];
        const shared = yield* withService(({ service }) =>
          Effect.gen(function* () {
            for (const id of [
              "scheduled-task:a",
              "scheduled-task:ran",
              "scheduled-task:user-off",
            ]) {
              yield* service.upsert(yield* taskInput(id), ScheduledTaskService.CHANGED_IN_APP);
            }
            yield* service.upsert(
              yield* taskInput("scheduled-task:off", { enabled: false }),
              ScheduledTaskService.CHANGED_IN_APP,
            );
            // One-time tasks due before the pause began and during it.
            for (const [id, runAt] of [
              ["scheduled-task:once-passed", "2026-12-14T09:00:20.000Z"],
              ["scheduled-task:once-during", "2026-12-14T09:01:00.000Z"],
            ] as const) {
              yield* service.upsert(
                yield* taskInput(id, { schedule: { type: "once", runAt } }),
                ScheduledTaskService.CHANGED_IN_APP,
              );
            }
            return (yield* service.upsert(
              yield* taskInput("scheduled-task:shared", { shared: { excludedEnvironmentIds: [] } }),
              ScheduledTaskService.CHANGED_IN_APP,
            )).task;
          }),
        );
        assert(shared.shared != null, "the task is shared");
        // What the old release wrote when it held pause-1, then run bookkeeping and a user's edit.
        yield* sql`CREATE TABLE IF NOT EXISTS scheduled_task_fleet_marks (
        task_id TEXT NOT NULL, pause_id TEXT NOT NULL, paused_updated_at TEXT NOT NULL,
        PRIMARY KEY (task_id, pause_id))`;
        yield* sql`INSERT INTO scheduled_task_fleet_holds (pause_id, held_at)
        VALUES ('pause-1', ${pausedAt})`;
        for (const id of marked) {
          yield* sql`UPDATE scheduled_tasks
          SET enabled = 0, next_run_at = NULL, backoff_interval_ms = NULL, updated_at = ${pausedAt}
          WHERE task_id = ${id}`;
          yield* sql`INSERT INTO scheduled_task_fleet_marks (task_id, pause_id, paused_updated_at)
          VALUES (${id}, 'pause-1', ${pausedAt})`;
          yield* sql`UPDATE scheduled_task_changed_by SET changed_by_json = ${pauseChanger}
          WHERE task_id = ${id}`;
        }
        yield* sql`UPDATE scheduled_tasks SET updated_at = '2026-12-14T09:00:45.000Z'
        WHERE task_id = 'scheduled-task:ran'`;
        yield* sql`UPDATE scheduled_task_changed_by
        SET changed_by_json = '{"kind":"ui","threadId":null,"at":"2026-12-14T09:00:50.000Z"}'
        WHERE task_id = 'scheduled-task:user-off'`;
        yield* TestClock.adjust("1 minute");

        yield* withService(({ service, poll, launches }) =>
          Effect.gen(function* () {
            const state = Effect.gen(function* () {
              const { tasks, fleetPausedSince } = yield* service.list();
              const marks = yield* sql<{ readonly name: string }>`
              SELECT name FROM sqlite_master WHERE name = 'scheduled_task_fleet_marks'`;
              return {
                enabled: Object.fromEntries(tasks.map((task) => [task.id, task.enabled])),
                scheduled: Object.fromEntries(
                  tasks
                    .filter(
                      ({ id }) => id === "scheduled-task:a" || id === "scheduled-task:once-during",
                    )
                    .map((task) => [task.id, task.nextRunAt]),
                ),
                sharedRevisionKept:
                  tasks.find((task) => task.id === shared.id)?.revision === shared.revision,
                fleetPausedSince,
                marks: marks.length,
              };
            });
            // Older machines may still hold pause-1 by turning tasks off, so nothing here may send
            // them a shared task turned back on until pause-1 is released.
            const upgraded = yield* state;
            yield* poll;
            expect({ ...upgraded, launches: yield* Ref.get(launches) }).toEqual({
              enabled: {
                "scheduled-task:a": false,
                "scheduled-task:off": false,
                "scheduled-task:once-during": false,
                "scheduled-task:once-passed": false,
                "scheduled-task:ran": false,
                "scheduled-task:shared": false,
                "scheduled-task:user-off": false,
              },
              scheduled: { "scheduled-task:a": null, "scheduled-task:once-during": null },
              sharedRevisionKept: true,
              fleetPausedSince: pausedAt,
              marks: 1,
              launches: 0,
            });

            const released = yield* service.holdFleetPause({ pauseId: "pause-1", held: false });
            expect({ ...(yield* state), startable: released.startableTasks }).toEqual({
              enabled: {
                "scheduled-task:a": true,
                "scheduled-task:off": false,
                "scheduled-task:once-during": true,
                "scheduled-task:once-passed": false,
                "scheduled-task:ran": true,
                "scheduled-task:shared": true,
                "scheduled-task:user-off": false,
              },
              scheduled: {
                "scheduled-task:a": "2026-12-14T09:01:30.000Z",
                "scheduled-task:once-during": "2026-12-14T09:01:00.000Z",
              },
              sharedRevisionKept: false,
              fleetPausedSince: null,
              marks: 0,
              startable: 4,
            });
          }),
        );
      }),
    ),
);

it.effect(
  "a release lets the machine go even if an older release's tasks cannot come back on",
  () =>
    inMemory(
      withService(({ service, sql, poll, launches }) =>
        Effect.gen(function* () {
          yield* service.upsert(
            yield* taskInput("scheduled-task:due"),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          yield* service.holdFleetPause({ pauseId: "pause-1", held: true });
          // Marks every restore fails to read.
          yield* sql`CREATE TABLE scheduled_task_fleet_marks (task_id TEXT NOT NULL)`;
          yield* sql`INSERT INTO scheduled_task_fleet_marks (task_id) VALUES ('scheduled-task:due')`;
          yield* TestClock.adjust("1 minute");

          const released = yield* service.holdFleetPause({ pauseId: "pause-1", held: false });
          yield* poll;

          expect({
            startable: released.startableTasks,
            pausedSince: (yield* service.list()).fleetPausedSince,
            launches: yield* Ref.get(launches),
          }).toEqual({ startable: 1, pausedSince: null, launches: 1 });
        }),
      ),
    ),
);

it.effect("a held machine starts nothing and refuses Run now until the pause is released", () =>
  inMemory(
    withService(({ service, poll, launches }) =>
      Effect.gen(function* () {
        const created = (yield* service.upsert(
          yield* taskInput("scheduled-task:due"),
          ScheduledTaskService.CHANGED_IN_APP,
        )).task;
        const before = yield* taskOf(service, created.id);
        const held = yield* service.holdFleetPause({ pauseId: "pause-1", held: true });
        const repeated = yield* service.holdFleetPause({ pauseId: "pause-1", held: true });
        yield* TestClock.adjust("10 minutes");
        yield* poll;
        const refused = yield* service.runNow({ id: created.id }).pipe(Effect.flip);
        const whileHeld = yield* service.list();

        expect({
          startable: [held.startableTasks, repeated.startableTasks],
          launches: yield* Ref.get(launches),
          refused: refused.message,
          pausedSince: whileHeld.fleetPausedSince,
          task: whileHeld.tasks[0],
        }).toEqual({
          startable: [0, 0],
          launches: 0,
          refused:
            "A fleet pause holds this machine's scheduled tasks. Resume the pause to run one.",
          pausedSince: "2026-12-14T09:00:00.000Z",
          task: before,
        });

        const released = yield* service.holdFleetPause({ pauseId: "pause-1", held: false });
        yield* poll;
        expect({
          startable: released.startableTasks,
          launches: yield* Ref.get(launches),
          pausedSince: (yield* service.list()).fleetPausedSince,
        }).toEqual({ startable: 1, launches: 1, pausedSince: null });
      }),
    ),
  ),
);

it.effect("a machine stays held until every pause that holds it is released", () =>
  inMemory(
    withService(({ service, poll, launches }) =>
      Effect.gen(function* () {
        yield* service.upsert(
          yield* taskInput("scheduled-task:due"),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        yield* service.holdFleetPause({ pauseId: "pause-1", held: true });
        yield* TestClock.adjust("1 minute");
        yield* service.holdFleetPause({ pauseId: "pause-2", held: true });
        const first = yield* service.holdFleetPause({ pauseId: "pause-1", held: false });
        yield* TestClock.adjust("1 minute");
        yield* poll;

        expect({
          startable: first.startableTasks,
          launches: yield* Ref.get(launches),
          pausedSince: (yield* service.list()).fleetPausedSince,
        }).toEqual({ startable: 0, launches: 0, pausedSince: "2026-12-14T09:01:00.000Z" });
      }),
    ),
  ),
);
