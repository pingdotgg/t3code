// @effect-diagnostics globalDate:off -- Local-time fixtures keep fixed_time tasks independent of the UTC offset.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  LaunchFenceHeldError,
  type LaunchFenceHold,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ScheduledTaskWebhookDeliveryId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as LaunchFence from "../launchFence/LaunchFence.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const noon = new Date(2026, 11, 10, 12).getTime();
const nextNoon = new Date(2026, 11, 11, 12).toISOString();
const timestamp = (time: number) => new Date(time).toISOString();
const threadId = ThreadId.make("thread:launched");
const interval = { type: "interval", everyMs: 60_000 } as const;
const fixedTime = { type: "fixed_time", timeOfDay: "12:00" } as const;

const withService = Effect.fnUntraced(function* (
  fence: Ref.Ref<LaunchFenceHold | null>,
  beforeFirstLaunch: Effect.Effect<void> = Effect.void,
) {
  const workers = new Map<string, Effect.Effect<void>>();
  const launches = yield* Ref.make<ReadonlyArray<ScheduledTaskId>>([]);
  const context = yield* Layer.build(
    ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(LaunchFence.LaunchFence, { enforced: false, read: Ref.get(fence) }),
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const context = yield* Effect.context<R>();
                workers.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
              }),
          }),
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: ({ initialMessage }) =>
              Ref.updateAndGet(launches, (ids) => [...ids, initialMessage!.scheduledTaskId!]).pipe(
                Effect.andThen((ids) => (ids.length === 1 ? beforeFirstLaunch : Effect.void)),
                Effect.as({ threadId, resumed: false } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(null),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          NodeCrypto.layer,
        ),
      ),
    ),
  );
  return {
    service: yield* ScheduledTaskService.ScheduledTaskService.pipe(Effect.provideContext(context)),
    tick: workers.get("scheduled-tasks")!,
    pending: workers.get("webhook-coalescing")!,
    launches: Ref.get(launches),
  };
});

const fixture = (state: LaunchFenceHold | null = null) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(noon - 60_000);
    return yield* Ref.make(state);
  });

const taskInput = (id: string, schedule: ScheduledTaskUpsertInput["schedule"] = interval) =>
  ({
    id: ScheduledTaskId.make(id),
    title: "Check progress",
    prompt: "Check progress",
    enabled: true,
    schedule,
    projectId: ProjectId.make("project:test"),
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    threadMode: "new_thread",
  }) satisfies ScheduledTaskUpsertInput;

const runState = Effect.fnUntraced(function* (id: ScheduledTaskId) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    nextRunAt: string | null;
    runCount: number;
    status: string;
    error: string | null;
    startedAt: string | null;
    enabled: number;
  }>`SELECT next_run_at AS nextRunAt, run_count AS runCount, last_run_status AS status,
         last_run_error AS error, last_run_at AS startedAt, enabled
       FROM scheduled_tasks WHERE task_id = ${id}`;
  return row;
});

const neverRun = (nextRunAt: string | null, enabled = 1) => ({
  nextRunAt,
  runCount: 0,
  status: "never",
  error: null,
  startedAt: null,
  enabled,
});

const succeeded = (startedAt: number, nextRunAt: string | null) => ({
  nextRunAt,
  runCount: 1,
  status: "succeeded",
  error: null,
  startedAt: timestamp(startedAt),
  enabled: 1,
});

it.effect("holds a due interval through repeated ticks, then dispatches it once", () =>
  Effect.gen(function* () {
    const fence = yield* fixture();
    const { service, tick, launches } = yield* withService(fence);
    const { id } = taskInput("interval");
    const paused = taskInput("paused");
    const future = taskInput("future", { type: "once", runAt: timestamp(noon + 10_001) });
    yield* service.upsert(taskInput(id));
    yield* service.upsert({ ...paused, enabled: false });
    yield* service.upsert(future);
    yield* Ref.set(fence, { state: "closed" });
    yield* TestClock.setTime(noon);
    yield* tick;
    yield* TestClock.adjust("5 seconds");
    yield* tick;
    assert.deepEqual(yield* launches, []);
    assert.deepEqual(yield* runState(id), neverRun(timestamp(noon)));

    yield* Ref.set(fence, null);
    yield* TestClock.adjust("5 seconds");
    yield* tick;
    yield* tick;
    assert.deepEqual(yield* launches, [id]);
    assert.deepEqual(yield* runState(id), succeeded(noon + 10_000, timestamp(noon + 70_000)));
    assert.deepEqual(yield* runState(paused.id), neverRun(null, 0));
    assert.deepEqual(yield* runState(future.id), neverRun(timestamp(noon + 10_001)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "keeps a due one-shot armed through a stale fence and dispatches it once after release",
  () =>
    Effect.gen(function* () {
      const fence = yield* fixture({ state: "stale" });
      const { service, tick, launches } = yield* withService(fence);
      const { id } = taskInput("once");
      yield* service.upsert(taskInput(id, { type: "once", runAt: timestamp(noon) }));
      yield* TestClock.setTime(noon);
      yield* tick;
      assert.deepEqual(yield* launches, []);
      assert.deepEqual(yield* runState(id), neverRun(timestamp(noon)));

      yield* Ref.set(fence, null);
      yield* TestClock.adjust("5 seconds");
      yield* tick;
      yield* tick;
      assert.deepEqual(yield* launches, [id]);
      assert.deepEqual(yield* runState(id), succeeded(noon + 5_000, null));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("checks the fence again between tasks selected on the same tick", () =>
  Effect.gen(function* () {
    const fence = yield* fixture();
    const { service, tick, launches } = yield* withService(fence);
    const first = taskInput("a-first");
    const second = taskInput("b-second");
    yield* service.upsert(first);
    yield* service.upsert(second);
    yield* service.registerRunHandler(first.id, () =>
      Ref.set(fence, { state: "closed" }).pipe(Effect.as({ threadId })),
    );
    yield* TestClock.setTime(noon);
    yield* tick;
    assert.deepEqual(yield* runState(first.id), succeeded(noon, timestamp(noon + 60_000)));
    assert.deepEqual(yield* runState(second.id), neverRun(timestamp(noon)));
    assert.deepEqual(yield* launches, []);

    yield* Ref.set(fence, null);
    yield* TestClock.adjust("5 seconds");
    yield* tick;
    assert.deepEqual(yield* runState(second.id), succeeded(noon + 5_000, timestamp(noon + 65_000)));
    assert.deepEqual(yield* launches, [second.id]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["launch", "handler", "restart"] as const)(
  "dispatches a long-held fixed-time occurrence after release (%s)",
  (path) =>
    Effect.gen(function* () {
      const fence = yield* fixture({ state: "unreadable", reason: "the file is not valid JSON" });
      const input = taskInput("fixed", fixedTime);
      const triggers = yield* Ref.make<ReadonlyArray<string>>([]);
      const releaseAt = noon + 20 * 60_000;
      if (path === "restart") {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { service, tick } = yield* withService(fence);
            yield* service.upsert(input);
            yield* TestClock.setTime(noon);
            yield* tick;
            assert.deepEqual(yield* runState(input.id), neverRun(timestamp(noon)));
          }),
        );
      }
      const { service, tick, launches } = yield* withService(fence);
      if (path !== "restart") yield* service.upsert(input);
      if (path === "handler") {
        yield* service.registerRunHandler(input.id, ({ trigger }) =>
          Ref.update(triggers, (all) => [...all, trigger]).pipe(Effect.as({ threadId })),
        );
      }
      yield* TestClock.setTime(releaseAt - 5_000);
      yield* tick;
      assert.deepEqual(yield* launches, []);
      assert.deepEqual(yield* Ref.get(triggers), []);
      assert.deepEqual(yield* runState(input.id), neverRun(timestamp(noon)));

      yield* Ref.set(fence, null);
      yield* TestClock.setTime(releaseAt);
      yield* tick;
      yield* TestClock.adjust("5 seconds");
      yield* tick;
      assert.deepEqual(yield* launches, path === "handler" ? [] : [input.id]);
      assert.deepEqual(yield* Ref.get(triggers), path === "handler" ? ["scheduled"] : []);
      assert.deepEqual(yield* runState(input.id), succeeded(releaseAt, nextNoon));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([600_000, 600_001])(
  "keeps the downtime grace at %i ms on an open restart",
  (delay) =>
    Effect.gen(function* () {
      const fence = yield* fixture({ state: "closed" });
      const input = taskInput("fixed", fixedTime);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { service, tick } = yield* withService(fence);
          yield* service.upsert(input);
          yield* tick;
        }),
      );
      yield* Ref.set(fence, null);
      yield* TestClock.setTime(noon + delay);
      const { tick, launches } = yield* withService(fence);
      yield* tick;
      if (delay === 600_000) {
        assert.deepEqual(yield* launches, [input.id]);
        assert.deepEqual(yield* runState(input.id), succeeded(noon + delay, nextNoon));
      } else {
        assert.deepEqual(yield* launches, []);
        assert.deepEqual(yield* runState(input.id), {
          ...neverRun(nextNoon),
          status: "failed",
          error: "Missed a scheduled run because the server was not running at that time.",
        });
      }
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("uses the original grace period for a task due after an observed release", () =>
  Effect.gen(function* () {
    const fence = yield* fixture({ state: "closed" });
    const { service, tick, launches } = yield* withService(fence);
    const input = taskInput("fixed", fixedTime);
    yield* service.upsert(input);
    yield* tick;
    yield* Ref.set(fence, null);
    yield* TestClock.adjust("5 seconds");
    yield* tick;
    yield* TestClock.setTime(noon + 600_001);
    yield* tick;
    assert.deepEqual(yield* launches, []);
    assert.deepEqual(yield* runState(input.id), {
      ...neverRun(nextNoon),
      status: "failed",
      error: "Missed a scheduled run because the server was not running at that time.",
    });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("waits for the current fixed-time slot when the clock steps back during a poll", () =>
  Effect.gen(function* () {
    const fence = yield* fixture();
    const { service, tick, launches } = yield* withService(fence);
    const first = taskInput("a-interval");
    const daily = taskInput("b-daily", fixedTime);
    const currentSlot = new Date(2026, 11, 11, 12).getTime();
    const followingSlot = new Date(2026, 11, 12, 12).toISOString();
    yield* service.upsert(first);
    yield* service.upsert(daily);
    yield* service.registerRunHandler(first.id, () =>
      TestClock.setTime(currentSlot - 1).pipe(Effect.as({ threadId })),
    );

    yield* TestClock.setTime(currentSlot);
    yield* tick;
    assert.deepEqual(yield* launches, []);
    assert.deepEqual(yield* runState(daily.id), neverRun(timestamp(noon)));

    yield* TestClock.setTime(currentSlot);
    yield* tick;
    yield* tick;
    assert.deepEqual(yield* launches, [daily.id]);
    assert.deepEqual(yield* runState(daily.id), succeeded(currentSlot, followingSlot));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  ["closed", ""],
  ["stale", " The fence has expired but has not been released."],
  ["unreadable", " The fence record cannot be read."],
] as const)("refuses run now with the %s fence error before changing the task", ([state, detail]) =>
  Effect.gen(function* () {
    const fence = yield* fixture({ state });
    const { service, launches } = yield* withService(fence);
    const input = taskInput("manual");
    yield* service.upsert(input);
    const refused = yield* service.runNow({ id: input.id }).pipe(Effect.flip);
    assert.equal(
      refused.message,
      `This account is paused for an update. Try again after the update finishes.${detail}`,
    );
    assert.instanceOf(refused.cause, LaunchFenceHeldError);
    assert.deepEqual(yield* launches, []);
    assert.deepEqual(yield* runState(input.id), neverRun(timestamp(noon)));

    yield* Ref.set(fence, null);
    const result = yield* service.runNow({ id: input.id });
    assert.equal(result.threadId, threadId);
    assert.deepEqual(yield* launches, [input.id]);
    assert.deepEqual(yield* runState(input.id), succeeded(noon - 60_000, timestamp(noon)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("lets a run already in flight finish while refusing another run of that task", () =>
  Effect.gen(function* () {
    const fence = yield* fixture();
    const { service, tick } = yield* withService(fence);
    const input = taskInput("running");
    yield* service.upsert(input);
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    yield* service.registerRunHandler(input.id, () =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
        Effect.as({ threadId }),
      ),
    );
    const running = yield* Effect.forkChild(service.runNow({ id: input.id }));
    yield* Deferred.await(started);
    yield* Ref.set(fence, { state: "closed" });
    yield* TestClock.setTime(noon);
    yield* tick;
    const refused = yield* service.runNow({ id: input.id }).pipe(Effect.flip);
    assert.instanceOf(refused.cause, LaunchFenceHeldError);
    assert.deepEqual(yield* runState(input.id), {
      ...neverRun(timestamp(noon)),
      status: "running",
      startedAt: timestamp(noon - 60_000),
    });

    yield* Deferred.succeed(finish, undefined);
    const completed = yield* Fiber.join(running);
    assert.equal(completed.threadId, threadId);
    assert.deepEqual(yield* runState(input.id), succeeded(noon - 60_000, timestamp(noon + 60_000)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const delivery = (
  task: { id: ScheduledTaskId; webhook?: { path: string } | undefined },
  relayDeliveryId?: string,
  bodyText = '{"key":"same"}',
): ScheduledTaskService.WebhookTriggerRequest => ({
  hookId: task.id,
  token: task.webhook!.path.split("/").at(-1)!,
  method: "POST",
  path: `/api/hooks/${task.id}`,
  query: "",
  headers: { "content-type": "application/json" },
  body: new TextEncoder().encode(bodyText),
  bodyText,
  ...(relayDeliveryId === undefined ? {} : { relayDeliveryId }),
});

const awaitRunCount = (
  service: ScheduledTaskService.ScheduledTaskService["Service"],
  taskId: ScheduledTaskId,
  count: number,
) =>
  service.subscribeList().pipe(
    Stream.filter(({ tasks }) =>
      tasks.some(({ id, runCount }) => id === taskId && runCount === count),
    ),
    Stream.runHead,
  );

it.effect("rate-limits direct and repeated relay deliveries without recording a claim", () =>
  Effect.gen(function* () {
    const fence = yield* fixture({ state: "closed" });
    const { service, launches } = yield* withService(fence);
    const { task } = yield* service.upsert(taskInput("hook", { type: "webhook" }));
    const sql = yield* SqlClient.SqlClient;
    const request = delivery(task, "immediate");
    const limited = {
      _tag: "rate_limited",
      outcome: "rate_limited",
    } satisfies ScheduledTaskService.WebhookTriggerResult;
    assert.deepEqual(yield* service.triggerWebhook({ ...request, hookId: "" }), {
      _tag: "not_found",
    });
    assert.deepEqual(yield* service.triggerWebhook({ ...request, token: "" }), {
      _tag: "not_found",
    });
    assert.deepEqual(yield* service.triggerWebhook(delivery(task)), limited);
    assert.deepEqual(
      yield* Effect.all([service.triggerWebhook(request), service.triggerWebhook(request)], {
        concurrency: "unbounded",
      }),
      [limited, limited],
    );
    assert.deepEqual(
      yield* sql`SELECT relay_delivery_id FROM scheduled_task_webhook_relay_deliveries`,
      [],
    );
    assert.deepEqual(yield* sql`SELECT delivery_id FROM scheduled_task_webhook_deliveries`, []);
    assert.deepEqual(yield* launches, []);
    assert.deepEqual(yield* runState(task.id), neverRun(null));

    yield* Ref.set(fence, null);
    assert.deepEqual(yield* service.triggerWebhook(request), {
      _tag: "accepted",
      deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:relay:immediate"),
      outcome: "accepted",
    });
    yield* awaitRunCount(service, task.id, 1);
    assert.deepEqual(yield* launches, [task.id]);
    assert.deepEqual(yield* runState(task.id), succeeded(noon - 60_000, null));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("defers an admitted immediate delivery waiting behind an in-flight launch", () =>
  Effect.gen(function* () {
    const fence = yield* fixture();
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const { service, launches } = yield* withService(
      fence,
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
    );
    const { task } = yield* service.upsert(taskInput("hook", { type: "webhook" }));
    for (const id of ["first", "second"]) {
      assert.deepEqual(yield* service.triggerWebhook(delivery(task, id)), {
        _tag: "accepted",
        deliveryId: ScheduledTaskWebhookDeliveryId.make(`delivery:relay:${id}`),
        outcome: "accepted",
      });
      if (id === "first") yield* Deferred.await(started);
    }
    yield* Ref.set(fence, { state: "closed" });
    yield* Deferred.succeed(finish, undefined);
    yield* TestClock.adjust("5 seconds");
    assert.deepEqual(yield* launches, [task.id]);
    assert.deepEqual(yield* runState(task.id), succeeded(noon - 60_000, null));

    yield* Ref.set(fence, null);
    yield* TestClock.adjust("5 seconds");
    yield* awaitRunCount(service, task.id, 2);
    assert.deepEqual(yield* launches, [task.id, task.id]);
    assert.deepEqual(yield* runState(task.id), {
      ...succeeded(noon - 50_000, null),
      runCount: 2,
    });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const drainPending = Effect.fnUntraced(function* (pending: Effect.Effect<void>) {
  const drained = yield* Deferred.make<void>();
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (...args) => {
        end(...args);
        if (span.name === "ScheduledTaskService.dispatchPendingWebhook") {
          Deferred.doneUnsafe(drained, Effect.void);
        }
      };
      return span;
    },
  });
  yield* pending.pipe(Effect.withTracer(tracer));
  yield* Deferred.await(drained);
});

it.effect("keeps a coalesced window pending until release, then dispatches it once", () =>
  Effect.gen(function* () {
    const fence = yield* fixture();
    const { service, pending, launches } = yield* withService(fence);
    const { task } = yield* service.upsert(
      taskInput("coalesced", {
        type: "webhook",
        dedupe: { coalesceKey: "{{body.key}}", coalesceWindowSeconds: 10 },
      }),
    );
    assert.deepEqual(yield* service.triggerWebhook(delivery(task, "owner")), {
      _tag: "accepted",
      deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:relay:owner"),
      outcome: "accepted",
    });
    assert.deepEqual(yield* service.triggerWebhook(delivery(task, "coalesced")), {
      _tag: "accepted",
      deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:relay:coalesced"),
      outcome: "coalesced",
    });
    yield* Ref.set(fence, { state: "unreadable" });
    yield* TestClock.adjust("10 seconds");
    yield* pending;
    yield* TestClock.adjust("5 seconds");
    yield* pending;
    const sql = yield* SqlClient.SqlClient;
    const entries = sql`SELECT delivery_id, state, due_at FROM scheduled_task_webhook_pending`;
    assert.deepEqual(yield* entries, [
      { delivery_id: "delivery:relay:owner", state: "pending", due_at: noon - 50_000 },
    ]);
    assert.deepEqual(yield* launches, []);
    assert.deepEqual(yield* runState(task.id), neverRun(null));

    yield* Ref.set(fence, null);
    yield* TestClock.adjust("5 seconds");
    yield* drainPending(pending);
    yield* pending;
    assert.deepEqual(yield* entries, []);
    assert.deepEqual(yield* launches, [task.id]);
    assert.deepEqual(yield* runState(task.id), succeeded(noon - 40_000, null));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("preserves a second pending window when a fence closes during the dispatch loop", () =>
  Effect.gen(function* () {
    const fence = yield* fixture();
    const { service, pending, launches } = yield* withService(
      fence,
      Ref.set(fence, { state: "closed" }),
    );
    const { task } = yield* service.upsert(
      taskInput("hook", {
        type: "webhook",
        dedupe: { coalesceKey: "{{body.key}}", coalesceWindowSeconds: 10 },
      }),
    );
    for (const id of ["first", "second"]) {
      assert.deepEqual(
        yield* service.triggerWebhook(delivery(task, id, JSON.stringify({ key: id }))),
        {
          _tag: "accepted",
          deliveryId: ScheduledTaskWebhookDeliveryId.make(`delivery:relay:${id}`),
          outcome: "accepted",
        },
      );
    }
    yield* TestClock.adjust("10 seconds");
    yield* drainPending(pending);
    const sql = yield* SqlClient.SqlClient;
    const entries = sql`SELECT delivery_id FROM scheduled_task_webhook_pending`;
    assert.deepEqual(yield* entries, [{ delivery_id: "delivery:relay:second" }]);
    assert.deepEqual(yield* launches, [task.id]);
    assert.deepEqual(yield* runState(task.id), succeeded(noon - 50_000, null));

    yield* Ref.set(fence, null);
    yield* TestClock.adjust("5 seconds");
    yield* drainPending(pending);
    assert.deepEqual(yield* entries, []);
    assert.deepEqual(yield* launches, [task.id, task.id]);
    assert.deepEqual(yield* runState(task.id), {
      ...succeeded(noon - 45_000, null),
      runCount: 2,
    });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
