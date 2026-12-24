import { create, toBinary } from "@bufbuild/protobuf";
import { assert, it } from "@effect/vitest";
import { headers } from "@nats-io/transport-node";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeScheduledTaskServiceLayer } from "../../../testkit/ScheduledTaskHarness.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { GetScheduleResponseSchema } from "../../_generated/proto/trogonai/scheduler/schedules/queries/v1/get_schedule_response_pb.ts";
import * as ScheduledTaskService from "../ScheduledTaskService.ts";
import { makeReconciler, type Binding } from "./Reconcile.ts";
import { InvalidCommand, makeWire, type Wire } from "./Wire.ts";

const layer = makeScheduledTaskServiceLayer();
const input = Schema.decodeEffect(ScheduledTaskUpsertInput)({
  commandId: "timer.task",
  title: "Review",
  prompt: "Review open changes.",
  projectId: "project",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
});

const initial = {
  nextRunAt: "1970-01-01T00:01:03.000Z",
  lastRunAt: null,
  paused: false,
  completed: false,
};

function remote() {
  const creates: Array<Parameters<Wire["create"]>[0]> = [];
  const calls: Array<string> = [];
  const wire: Wire = {
    create: (command) => {
      creates.push(command);
      calls.push(`create:${command.scheduleId}`);
      return Promise.resolve();
    },
    pause: ({ scheduleId }) => {
      calls.push(`pause:${scheduleId}`);
      return Promise.resolve();
    },
    resume: ({ scheduleId }) => {
      calls.push(`resume:${scheduleId}`);
      return Promise.resolve();
    },
    remove: ({ scheduleId }) => {
      calls.push(`remove:${scheduleId}`);
      return Promise.resolve();
    },
    get: () => Promise.resolve(initial),
  };
  return { wire, creates, calls };
}

it.effect("replays an uncertain create across restarts and retires it before arming the edit", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    const original = yield* input;
    const { task } = yield* service.upsert(original);
    const { wire, calls, creates } = remote();
    const options = { sql, wire, owner: "west", changed: Effect.void };
    const disconnected = {
      ...wire,
      create: async (command: Parameters<Wire["create"]>[0]) => {
        await wire.create(command);
        throw new Error("Reply lost");
      },
    };
    yield* makeReconciler({ ...options, wire: disconnected })
      .sync([task])
      .pipe(Effect.flip);
    const first = creates[0]!;
    assert.match(first.scheduleId, /^5268e86d13f11fff[0-9a-f]{16}$/);
    assert.match(first.subject, /^t3code\.due\.v1\.service\.west\.[0-9a-f]{64}$/);
    const { task: edited } = yield* service.upsert({
      ...original,
      id: task.id,
      schedule: { type: "fixed_time", timeOfDay: "08:30", weekdays: [6, 0, 6] },
    });
    const { sync } = makeReconciler(options);
    yield* sync([edited]);
    assert.deepEqual(creates[1], first);
    const second = creates[2]!;
    assert.notEqual(second.scheduleId, first.scheduleId);
    assert.equal(second.subject, first.subject);
    assert.include(second.timing, { type: "cron", expr: "0 30 8 * * 1,7" });
    yield* TestClock.setTime(Date.parse(initial.nextRunAt) + 1_000);
    const { task: equivalent } = yield* service.upsert({
      ...original,
      id: task.id,
      schedule: { type: "fixed_time", timeOfDay: "08:30", weekdays: [0, 6] },
    });
    assert.equal(equivalent.nextRunAt, initial.nextRunAt);
    yield* sync([equivalent]);
    const [pending] = yield* sql<Binding>`SELECT * FROM trogon_task_schedules`;
    assert.equal(pending?.schedule_id, second.scheduleId);
    assert.isNull(pending?.active_from);
    assert.equal(pending?.retired, 0);
    yield* sync([(yield* service.setEnabled({ id: task.id, enabled: false })).task]);
    yield* sync([(yield* service.setEnabled({ id: task.id, enabled: true })).task]);
    yield* makeReconciler({ ...options, owner: "east" })
      .sync([])
      .pipe(Effect.flip);
    yield* sync([]);
    assert.deepEqual(calls, [
      `create:${first.scheduleId}`,
      `create:${first.scheduleId}`,
      `remove:${first.scheduleId}`,
      `create:${second.scheduleId}`,
      `pause:${second.scheduleId}`,
      `resume:${second.scheduleId}`,
      `remove:${second.scheduleId}`,
    ]);
    assert.deepEqual(yield* sql`SELECT * FROM trogon_task_schedules`, []);
  }).pipe(Effect.provide(layer), Effect.provideService(ServerActivation, Effect.never)),
);

it.effect("does not advance a task past an undelivered slot or restore one already handled", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    const { task } = yield* service.upsert(yield* input);
    const { wire } = remote();
    let notifications = 0;
    const changed = Effect.sync(() => {
      notifications++;
    });
    const options = { sql, wire, owner: "west", changed };
    yield* makeReconciler(options).sync([task]);
    const current = (yield* service.list()).tasks[0]!;
    assert.equal(current.nextRunAt, initial.nextRunAt);
    const advanced = {
      ...initial,
      lastRunAt: initial.nextRunAt,
      nextRunAt: "1970-01-01T00:02:03.000Z",
    };
    const remoteAhead = makeReconciler({
      ...options,
      wire: { ...wire, get: () => Promise.resolve(advanced) },
    });
    yield* remoteAhead.sync([current]);
    assert.equal((yield* service.list()).tasks[0]?.nextRunAt, initial.nextRunAt);
    yield* sql`UPDATE trogon_task_schedules SET last_sequence = '1', last_at = ${initial.nextRunAt}`;
    yield* makeReconciler(options).sync([current]).pipe(Effect.flip);
    yield* remoteAhead.sync([current]);
    assert.equal((yield* service.list()).tasks[0]?.nextRunAt, advanced.nextRunAt);
    assert.equal(notifications, 2);
    yield* service.delete({ id: task.id });
    const [binding] = yield* sql<Binding>`SELECT * FROM trogon_task_schedules`;
    assert.equal(binding?.retired, 1);
    yield* remoteAhead.sync([]);
    assert.deepEqual(yield* sql`SELECT * FROM trogon_task_schedules`, []);
  }).pipe(Effect.provide(layer), Effect.provideService(ServerActivation, Effect.never)),
);

it.effect("isolates a failed timer, keeps webhooks local and retains a recovering one-shot", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    const base = yield* input;
    yield* service.upsert(base);
    yield* service.upsert({
      ...base,
      id: ScheduledTaskId.make("hook"),
      schedule: { type: "webhook" },
    });
    const { task } = yield* service.upsert({
      ...base,
      id: ScheduledTaskId.make("once"),
      schedule: { type: "once", runAt: initial.nextRunAt },
    });
    const { wire, creates } = remote();
    const { sync } = makeReconciler({
      sql,
      owner: "west",
      changed: Effect.void,
      wire: {
        ...wire,
        create: (command) =>
          command.timing.type === "every"
            ? Promise.reject(new InvalidCommand())
            : wire.create(command),
      },
    });
    yield* sync((yield* service.list()).tasks).pipe(Effect.flip);
    assert.equal(creates.length, 1);
    assert.deepEqual(creates[0]?.timing, { type: "at", at: initial.nextRunAt });
    yield* sql`UPDATE scheduled_tasks SET next_run_at = NULL, last_run_status = 'running',
      last_run_at = ${initial.nextRunAt} WHERE task_id = ${task.id}`;
    yield* sync((yield* service.list()).tasks).pipe(Effect.flip);
    const bindings = yield* sql<Binding>`SELECT * FROM trogon_task_schedules ORDER BY task_id`;
    assert.deepEqual(
      bindings.map((row) => [row.task_id, row.state]),
      [
        [task.id, "active"],
        ["scheduled-task:timer.task", "create"],
      ],
    );
    yield* service.delete({ id: ScheduledTaskId.make("scheduled-task:timer.task") });
    yield* sync((yield* service.list()).tasks);
    assert.equal((yield* sql`SELECT task_id FROM trogon_task_schedules`).length, 1);
  }).pipe(Effect.provide(layer), Effect.provideService(ServerActivation, Effect.never)),
);

it.effect(
  "anchors an interval at its next run and keeps that anchor when the task is recreated",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(yield* input);
      const { wire, creates } = remote();
      const onLattice = {
        ...wire,
        get: () => Promise.resolve({ ...initial, nextRunAt: task.nextRunAt }),
      };
      const { sync } = makeReconciler({
        sql,
        wire: onLattice,
        owner: "west",
        changed: Effect.void,
      });
      yield* sync([task]);
      yield* sql`UPDATE trogon_task_schedules SET created_at = 'earlier'`;
      yield* sync((yield* service.list()).tasks);
      assert.equal(creates.length, 2);
      const startsAt = task.nextRunAt;
      if (startsAt === null) return assert.fail("Expected an interval task to have a next run.");
      assert.deepEqual(creates[0]?.timing, { type: "every", everyMs: 60000, startsAt });
      assert.deepEqual(creates[1]?.timing, creates[0]?.timing);
      yield* sync((yield* service.list()).tasks);
      assert.equal(creates.length, 2);
    }).pipe(Effect.provide(layer), Effect.provideService(ServerActivation, Effect.never)),
);

it.effect("reads a timer under either schedule id form and refuses another timer's summary", () =>
  Effect.promise(async () => {
    const hex = "5268e86d13f11fff0123456789abcdef";
    const read = (scheduleId: string) => {
      const reply = headers();
      reply.set("Content-Type", "application/protobuf");
      const schedule = { scheduleId, enabled: true, completed: false };
      const data = toBinary(
        GetScheduleResponseSchema,
        create(GetScheduleResponseSchema, { schedule }),
      );
      const nc = { request: () => Promise.resolve({ headers: reply, data }) };
      return makeWire(nc as unknown as Parameters<typeof makeWire>[0], "west").get(hex);
    };
    const summary = { completed: false, paused: false, nextRunAt: null, lastRunAt: null };
    assert.deepEqual(await read(hex), summary);
    assert.deepEqual(await read("sch_5268e86d-13f1-1fff-0123-456789abcdef"), summary);
    const other = await read("sch_5268e86d-13f1-1fff-0123-456789abcdee").catch((cause) => cause);
    assert.instanceOf(other, Error);
  }),
);
