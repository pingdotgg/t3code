import { assert, it } from "@effect/vitest";
import { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import {
  makeScheduledTaskDepsLayer,
  makeStubLaunchResult,
} from "../../../testkit/ScheduledTaskHarness.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as SecretResolverTestkit from "../../secrets/SecretResolver.testkit.ts";
import { ServerActivation } from "../../serverActivation.ts";
import * as Service from "../ScheduledTaskService.ts";
import { TaskClock, type OnOccurrence, type Tasks } from "../TaskClock.ts";
import * as TrogonClock from "./Clock.ts";
import { deliver, interruptedDelivery } from "./Delivery.ts";
import { makeReconciler, subjectFor } from "./Reconcile.ts";
import type { Delivery } from "./Transport.ts";

const scheduleId = "a".repeat(32);
const at = "1970-01-01T00:01:00.000Z";
const input = Schema.decodeEffect(ScheduledTaskUpsertInput)({
  commandId: "timer",
  title: "Review",
  prompt: "Review open changes.",
  projectId: "project",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
});

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const registered =
    yield* Deferred.make<
      (delivery: Delivery, beforeFind?: Effect.Effect<void>) => Effect.Effect<boolean>
    >();
  const clock = Layer.effect(
    TaskClock,
    Effect.gen(function* () {
      const local = yield* TaskClock;
      return TaskClock.of({
        ...local,
        interruptedDelivery: interruptedDelivery(sql),
        register: Effect.fnUntraced(function* <E, R>(run: OnOccurrence<E, R>, tasks: Tasks) {
          const context = yield* Effect.context<R>();
          yield* Deferred.succeed(registered, (delivery, beforeFind = Effect.void) =>
            deliver(
              sql,
              "west",
              {
                ...tasks,
                find: (id) => beforeFind.pipe(Effect.andThen(tasks.find(id))),
              },
              run,
              delivery,
              Effect.void,
            ).pipe(Effect.provideContext(context), Effect.orDie),
          );
        }),
      });
    }),
  ).pipe(Layer.provide(Service.layerLocalClock));
  const launches: string[] = [];
  const layer = Service.layer.pipe(
    Layer.provide(clock),
    Layer.provide(
      makeScheduledTaskDepsLayer({
        sql,
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
          launch: (request) => {
            launches.push(request.title);
            return Effect.succeed(makeStubLaunchResult(ThreadId.make("test-thread"), request));
          },
        }),
      }),
    ),
  );
  return { layer, launches, receive: Deferred.await(registered) };
});

const seed = Effect.gen(function* () {
  const service = yield* Service.ScheduledTaskService;
  const sql = yield* SqlClient.SqlClient;
  const { task } = yield* service.upsert(yield* input);
  yield* sql`INSERT INTO trogon_task_schedules
    (task_id,owner,schedule_id,definition,created_at,state,command_id)
    VALUES (${task.id},'west',${scheduleId},'{"type":"every","everyMs":60000}', ${task.createdAt},'active','create')`;
  return { subject: subjectFor("west", task.id), scheduleId, sequence: "1", expired: false, at };
});

it.effect("commits one decision per slot, retries gaps and rejects stale revisions", () =>
  Effect.gen(function* () {
    const { layer, launches, receive } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Service.ScheduledTaskService;
      const first = yield* seed;
      const send = yield* receive;
      yield* TestClock.setTime(660_000);
      const next = { ...first, sequence: "2", at: "1970-01-01T00:02:00.000Z" };
      assert.isFalse(yield* send(next));
      assert.isTrue(yield* send(first));
      assert.isTrue(yield* send(first));
      assert.deepEqual(launches, ["Review"]);
      yield* TestClock.setTime(720_001);
      assert.isTrue(yield* send(next));
      const [task] = (yield* service.list()).tasks;
      assert.equal(task?.runCount, 1);
      assert.match(task?.lastRunError ?? "", /Missed a scheduled run/);
      yield* service.upsert({
        ...(yield* input),
        id: task!.id,
        schedule: { type: "interval", everyMs: 120_000 },
      });
      assert.isTrue(yield* send({ ...first, sequence: "3", at: "1970-01-01T00:12:00.000Z" }));
      assert.deepEqual(launches, ["Review"]);
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(Sqlite.layerMemory),
    Effect.provideService(ServerActivation, Effect.never),
  ),
);

it.effect("acknowledges disabled and deleted tasks without starting an attempt", () =>
  Effect.gen(function* () {
    const { layer, launches, receive } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Service.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      const delivery = yield* seed;
      const send = yield* receive;
      const { id } = (yield* service.list()).tasks[0]!;
      yield* service.setEnabled({ id, enabled: false });
      yield* TestClock.setTime(75_000);
      assert.isTrue(yield* send(delivery));
      assert.deepEqual(yield* sql`SELECT last_sequence FROM trogon_task_schedules`, [
        { last_sequence: "1" },
      ]);
      yield* service.setEnabled({ id, enabled: true });
      assert.isTrue(
        yield* send(
          { ...delivery, sequence: "2" },
          service.delete({ id }).pipe(Effect.asVoid, Effect.orDie),
        ),
      );
      assert.deepEqual(yield* sql`SELECT * FROM trogon_task_attempts`, []);
      assert.deepEqual(launches, []);
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(Sqlite.layerMemory),
    Effect.provideService(ServerActivation, Effect.never),
  ),
);

it.effect("an expired delivery cannot skip a replacement saved after the binding read", () =>
  Effect.gen(function* () {
    const { layer, receive } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Service.ScheduledTaskService;
      const delivery = yield* seed;
      const send = yield* receive;
      const { id } = (yield* service.list()).tasks[0]!;
      const runAt = "1970-01-01T00:02:00.000Z";
      yield* TestClock.setTime(75_000);
      const replace = service
        .upsert({
          ...(yield* input),
          id,
          schedule: { type: "once", runAt },
        })
        .pipe(Effect.andThen(TestClock.setTime(121_000)), Effect.orDie);
      assert.isTrue(yield* send({ ...delivery, expired: true }, replace));
      const [task] = (yield* service.list()).tasks;
      assert.equal(task?.nextRunAt, runAt);
      assert.isNull(task?.lastRunError);
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(Sqlite.layerMemory),
    Effect.provideService(ServerActivation, Effect.never),
  ),
);

const interrupt = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO trogon_task_attempts (task_id, started_at, schedule_id, sequence, slot)
    SELECT task_id, ${at}, schedule_id, '1', ${at} FROM trogon_task_schedules`;
  yield* sql`UPDATE scheduled_tasks SET last_run_status='running',last_run_at=${at}`;
  yield* TestClock.setTime(75_000);
});

const accept = (commandId: string, acceptedAt = at) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_command_receipts
    (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
    VALUES (${commandId}, 'thread', 'test-thread','thread.launch',${acceptedAt},1,'accepted',NULL)`;
  });

const localLayer = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Service.layer.pipe(
    Layer.provide(TrogonClock.layer.pipe(Layer.provide(Service.layerLocalClock))),
    Layer.provide(makeScheduledTaskDepsLayer({ sql })),
    Layer.provide(SecretResolverTestkit.layerTest()),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
  );
});

const restartLocal = Effect.gen(function* () {
  const { tasks } = yield* Service.ScheduledTaskService.use((service) => service.list()).pipe(
    Effect.provide(yield* localLayer),
  );
  return tasks[0]!;
});

it.effect.each([
  { accepted: true, removed: true },
  { accepted: false, removed: true },
  { accepted: false, removed: false },
])(
  "keeps the edited schedule on restart (accepted = $accepted, timer removed = $removed)",
  ({ accepted, removed }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const runAt = "1970-01-02T00:01:00.000Z";
      yield* Effect.gen(function* () {
        const service = yield* Service.ScheduledTaskService;
        yield* seed;
        yield* interrupt;
        if (accepted) yield* accept(`scheduled-task:trogon:${scheduleId}:1`);
        const { id } = (yield* service.list()).tasks[0]!;
        yield* service.upsert({ ...(yield* input), id, schedule: { type: "once", runAt } });
        if (removed) {
          const unexpected = () => Promise.reject(new Error("Unexpected timer command"));
          yield* makeReconciler({
            sql,
            owner: "west",
            changed: Effect.void,
            wire: {
              create: unexpected,
              pause: unexpected,
              resume: unexpected,
              get: unexpected,
              remove: () => Promise.resolve(),
            },
          }).sync([]);
          assert.deepEqual(yield* sql`SELECT * FROM trogon_task_schedules`, []);
          const [edited] = (yield* service.list()).tasks;
          const receipt = yield* interruptedDelivery(sql)(edited!);
          assert.equal(receipt?.fireKey, `trogon:${scheduleId}:1`);
          assert.isNull(receipt?.retrySlot);
        }
      }).pipe(Effect.provide((yield* setup).layer));
      const task = yield* restartLocal;
      assert.equal(task.nextRunAt, runAt);
      assert.equal(task.runCount, accepted ? 1 : 0);
      assert.deepEqual(yield* sql`SELECT * FROM trogon_task_attempts`, []);
    }).pipe(
      Effect.provide(Sqlite.layerMemory),
      Effect.provideService(ServerActivation, Effect.never),
    ),
);

it.effect("retries cleanup after completion and the acceptance lookup both fail", () =>
  Effect.gen(function* () {
    const { layer, launches, receive } = yield* setup;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* Service.ScheduledTaskService;
      const delivery = yield* seed;
      const send = yield* receive;
      yield* TestClock.setTime(60_000);
      yield* accept(`scheduled-task:trogon:${scheduleId}:1`);
      yield* sql`ALTER TABLE orchestration_command_receipts RENAME TO offline_receipts`;
      yield* sql`CREATE TRIGGER fail_completion BEFORE UPDATE OF last_run_status ON scheduled_tasks
        WHEN NEW.last_run_status = 'succeeded' BEGIN SELECT RAISE(ABORT, 'write failed'); END`;
      assert.equal((yield* Effect.exit(send(delivery)))._tag, "Failure");
      assert.equal((yield* service.list()).tasks[0]?.lastRunStatus, "running");
      assert.isFalse(yield* send(delivery));
      const [pending] = (yield* service.list()).tasks;
      yield* service.runNow({ id: pending!.id }).pipe(Effect.flip);
      assert.deepEqual(yield* sql`SELECT slot FROM trogon_task_attempts`, [{ slot: at }]);
      yield* sql`DROP TRIGGER fail_completion`;
      yield* sql`ALTER TABLE offline_receipts RENAME TO orchestration_command_receipts`;
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* service.list()).tasks[0]?.runCount, 1);
      assert.deepEqual(yield* sql`SELECT * FROM trogon_task_attempts`, []);
      assert.isTrue(yield* send(delivery));
      assert.deepEqual(launches, ["Review"]);
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(Sqlite.layerMemory),
    Effect.provideService(ServerActivation, Effect.never),
  ),
);

it.effect("a malformed receipt leaves its task running while later tasks recover", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.gen(function* () {
      const service = yield* Service.ScheduledTaskService;
      yield* seed;
      yield* service.upsert({ ...(yield* input), id: ScheduledTaskId.make("z-later") });
      yield* interrupt;
      const [task] = (yield* service.list()).tasks;
      yield* sql`ALTER TABLE trogon_task_attempts RENAME TO offline_attempts`;
      const error = yield* interruptedDelivery(sql)(task!).pipe(Effect.flip);
      assert.isTrue(SqlError.isSqlError(error.cause));
      yield* sql`ALTER TABLE offline_attempts RENAME TO trogon_task_attempts`;
      yield* sql`UPDATE trogon_task_attempts SET slot = 'invalid'`;
    }).pipe(Effect.provide((yield* setup).layer));
    yield* restartLocal;
    assert.deepEqual(
      yield* sql`SELECT task_id, last_run_status FROM scheduled_tasks ORDER BY task_id`,
      [
        { task_id: "scheduled-task:timer", last_run_status: "running" },
        { task_id: "z-later", last_run_status: "failed" },
      ],
    );
    assert.deepEqual(yield* sql`SELECT slot FROM trogon_task_attempts`, [{ slot: "invalid" }]);
  }).pipe(
    Effect.provide(Sqlite.layerMemory),
    Effect.provideService(ServerActivation, Effect.never),
  ),
);

const interruptedOnce = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const service = yield* Service.ScheduledTaskService;
  const { task } = yield* service.upsert({
    ...(yield* input),
    schedule: { type: "once", runAt: at },
  });
  yield* sql`INSERT INTO trogon_task_schedules
    (task_id,owner,schedule_id,definition,created_at,state,command_id)
    VALUES (${task.id},'west',${scheduleId},${JSON.stringify({ type: "at", at })},${task.createdAt},'active','create')`;
  yield* interrupt;
});

it.effect("local rollback waits for an acceptance lookup before releasing a one-shot", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* interruptedOnce.pipe(Effect.provide((yield* setup).layer));
    yield* accept(`scheduled-task:trogon:${scheduleId}:1`);
    yield* sql`ALTER TABLE orchestration_command_receipts RENAME TO offline_receipts`;
    yield* Effect.gen(function* () {
      const service = yield* Service.ScheduledTaskService;
      const [pending] = (yield* service.list()).tasks;
      assert.equal(pending?.lastRunStatus, "running");
      assert.deepEqual(yield* sql`SELECT slot FROM trogon_task_attempts`, [{ slot: at }]);
      yield* sql`ALTER TABLE offline_receipts RENAME TO orchestration_command_receipts`;
      yield* TestClock.adjust("5 seconds");
      const [recovered] = (yield* service.list()).tasks;
      assert.equal(recovered?.runCount, 1);
      assert.isNull(recovered?.nextRunAt);
      assert.deepEqual(yield* sql`SELECT * FROM trogon_task_attempts`, []);
    }).pipe(Effect.provide(yield* localLayer));
  }).pipe(
    Effect.provide(Sqlite.layerMemory),
    Effect.provideService(ServerActivation, Effect.never),
  ),
);

it.effect("local rollback keeps today's eligible slot after yesterday's accepted run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const slot = (day: number) =>
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 9, day, hour: 9, minute: 0, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    const yesterday = DateTime.formatIso(slot(9));
    yield* TestClock.setTime(DateTime.toEpochMillis(slot(9)) - 60_000);
    yield* Effect.gen(function* () {
      const service = yield* Service.ScheduledTaskService;
      const { task } = yield* service.upsert({
        ...(yield* input),
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
      });
      assert.equal(task.nextRunAt, yesterday);
      yield* sql`INSERT INTO trogon_task_attempts (task_id, started_at, schedule_id, sequence, slot)
        VALUES (${task.id}, ${yesterday}, ${scheduleId}, '1', ${yesterday})`;
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = ${yesterday}`;
      yield* accept(`scheduled-task:trogon:${scheduleId}:1`, yesterday);
    }).pipe(Effect.provide((yield* setup).layer));
    yield* TestClock.setTime(DateTime.toEpochMillis(slot(10)) + 60_000);
    const task = yield* restartLocal;
    assert.equal(task.runCount, 1);
    assert.equal(task.nextRunAt, DateTime.formatIso(slot(10)));
  }).pipe(
    Effect.provide(Sqlite.layerMemory),
    Effect.provideService(ServerActivation, Effect.never),
  ),
);

it.effect("a second local restart checks the accepted local retry while cleanup is offline", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* interruptedOnce.pipe(Effect.provide((yield* setup).layer));
    const first = yield* restartLocal;
    assert.equal(first.nextRunAt, at);
    assert.equal(first.runCount, 0);
    assert.deepEqual(yield* sql`SELECT retired FROM trogon_task_schedules`, [{ retired: 1 }]);
    assert.deepEqual(yield* sql`SELECT * FROM trogon_task_attempts`, []);
    yield* sql`UPDATE scheduled_tasks SET last_run_status='running',last_run_at='1970-01-01T00:01:15.000Z'`;
    yield* accept(`scheduled-task:${first.id}:75000:scheduled`);
    const second = yield* restartLocal;
    assert.isNull(second.nextRunAt);
    assert.equal(second.runCount, 1);
  }).pipe(
    Effect.provide(Sqlite.layerMemory),
    Effect.provideService(ServerActivation, Effect.never),
  ),
);

it.effect.each([true, false])(
  "checks the stable command receipt on restart (accepted = %s)",
  (accepted) =>
    Effect.gen(function* () {
      const first = yield* seed.pipe(Effect.provide((yield* setup).layer));
      yield* interrupt;
      if (accepted) yield* accept(`scheduled-task:trogon:${scheduleId}:1`);
      const { layer, launches, receive } = yield* setup;
      yield* Effect.gen(function* () {
        const send = yield* receive;
        assert.isTrue(yield* send(first));
        assert.isTrue(yield* send(first));
        assert.equal(launches.length, accepted ? 0 : 1);
        const service = yield* Service.ScheduledTaskService;
        const [task] = (yield* service.list()).tasks;
        assert.equal(task?.runCount, 1);
        assert.equal(task?.nextRunAt, "1970-01-01T00:02:00.000Z");
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(Sqlite.layerMemory),
      Effect.provideService(ServerActivation, Effect.never),
    ),
);
