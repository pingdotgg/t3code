import { assert, it } from "@effect/vitest";
import { ScheduledTaskUpsertInput, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeScheduledTaskDepsLayer,
  makeStubLaunchResult,
} from "../../../testkit/ScheduledTaskHarness.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ServerActivation } from "../../serverActivation.ts";
import * as Service from "../ScheduledTaskService.ts";
import { TaskClock, type OnOccurrence, type Tasks } from "../TaskClock.ts";
import { deliver, interruptedDelivery } from "./Delivery.ts";
import { subjectFor } from "./Reconcile.ts";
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
  const registered = yield* Deferred.make<(delivery: Delivery) => Effect.Effect<boolean>>();
  const clock = Layer.effect(
    TaskClock,
    Effect.gen(function* () {
      const local = yield* TaskClock;
      return TaskClock.of({
        ...local,
        interruptedDelivery: interruptedDelivery(sql),
        register: Effect.fnUntraced(function* <E, R>(run: OnOccurrence<E, R>, tasks: Tasks) {
          const context = yield* Effect.context<R>();
          yield* Deferred.succeed(registered, (delivery) =>
            deliver(sql, "west", tasks, run, delivery, Effect.void).pipe(
              Effect.provideContext(context),
              Effect.orDie,
            ),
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
    VALUES (${task.id},'west',${scheduleId},'{}',${task.createdAt},'active','create')`;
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

it.effect.each([true, false])(
  "checks the stable command receipt on restart (accepted = %s)",
  (accepted) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const first = yield* seed.pipe(Effect.provide((yield* setup).layer));
      yield* TestClock.setTime(75_000);
      yield* sql`UPDATE trogon_task_schedules SET running_sequence='1', running_at=${at}`;
      yield* sql`UPDATE scheduled_tasks SET last_run_status='running',last_run_at=${at}`;
      if (accepted)
        yield* sql`INSERT INTO orchestration_command_receipts
      (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
      VALUES (${`scheduled-task:trogon:${scheduleId}:1`}, 'thread', 'test-thread','thread.launch',${at},1,'accepted',NULL)`;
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
