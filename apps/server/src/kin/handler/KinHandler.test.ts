import { assert, it } from "@effect/vitest";
import { KinChatId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { HOUR_MS, MINUTE_MS } from "../durations.ts";
import * as Budget from "../lead/KinBudget.ts";
import * as LeadDelivery from "../lead/LeadDelivery.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import * as TriggerScheduler from "../triggers/KinTriggerScheduler.ts";
import * as TriggerService from "../triggers/KinTriggerService.ts";
import { fixture, item, orgId, seed } from "../triggers/routines.testkit.ts";
import * as Handler from "./KinHandler.ts";

const start = Date.parse("2026-11-09T09:00:00.000Z");
const taskAt = Date.parse("2026-11-10T02:30:00.000Z");
const remindAt = taskAt;
const reminder = item("def-r", {
  title: "Check the samples",
  kind: "deferral",
  path: "deferrals/def-r.md",
  due: "2026-11-10T08:00+05:30",
  on_due: "remind",
  chat: KinChatId.make("chat-a"),
});
const task = item("sch-prs", {
  title: "Open PRs digest",
  kind: "deferral",
  path: "deferrals/sch-prs.md",
  every: { at: "08:00", days: [1, 2, 3, 4, 5] },
  chat: KinChatId.make("chat-a"),
});

const dependencies = TriggerService.layer.pipe(
  Layer.provideMerge(LeadDelivery.layer),
  Layer.provideMerge(Budget.layer.pipe(Layer.provide(MemoryCache.layer))),
  Layer.provideMerge(fixture([reminder, task])),
);

const setup = Effect.fn("test.handlerSetup")(function* () {
  yield* seed();
  yield* TestClock.setTime(start);
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_trigger_settings VALUES
    (${orgId}, 'Asia/Kolkata', '08:30', '18:30', '03:00', 0, 1, '09:00', '{"from":"21:00","to":"08:00"}')`;
});

const drain = Effect.flatMap(Handler.KinHandler, (handler) => handler.drain(orgId)).pipe(
  Effect.provide(Handler.layer),
);
const wakeClock = Effect.flatMap(TriggerScheduler.KinTriggerScheduler, (scheduler) =>
  scheduler.runDue(),
);
const queued = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql`SELECT 1 FROM kin_events WHERE org_id = ${orgId} AND tag = 'deferral.due'`,
);
const settled = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) =>
    sql<{ attempts: number; retryAt: number | null; outcome: string | null }>`
    SELECT attempts, retry_at AS "retryAt", outcome_json AS outcome
    FROM kin_trigger_inbox WHERE org_id = ${orgId} ORDER BY fire_id`,
);

it.effect("an abort after act rolls back the wake and a restarted drain queues it once", () =>
  Effect.gen(function* () {
    yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* (yield* TriggerService.KinTriggerService).syncItem(reminder);
    yield* TestClock.setTime(remindAt);
    yield* wakeClock;
    yield* sql`CREATE TEMP TRIGGER abort_outcome BEFORE UPDATE OF outcome_json ON kin_trigger_inbox
      BEGIN SELECT RAISE(ABORT, 'cut between act and outcome'); END`;
    assert.equal((yield* drain.pipe(Effect.flip))._tag, "KinHandlerError");
    assert.lengthOf(yield* queued, 0);
    assert.deepStrictEqual(yield* settled, [{ attempts: 0, retryAt: null, outcome: null }]);
    yield* sql`DROP TRIGGER abort_outcome`;
    yield* drain;
    yield* drain;
    assert.lengthOf(yield* queued, 1);
    assert.deepStrictEqual(yield* settled, [
      { attempts: 0, retryAt: null, outcome: '{"outcome":"queued"}' },
    ]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect(
  "after downtime the reminder rings once with a late note and the old task is skipped",
  () =>
    Effect.gen(function* () {
      yield* setup();
      const service = yield* TriggerService.KinTriggerService;
      yield* service.syncItem(reminder);
      yield* service.syncItem(task);
      yield* TestClock.setTime(taskAt + 3 * HOUR_MS);
      yield* wakeClock;
      yield* drain;
      yield* drain;
      const sql = yield* SqlClient.SqlClient;
      assert.lengthOf(yield* queued, 1);
      const [delivery] = yield* sql<{ body: string }>`SELECT fallback_body AS body
      FROM kin_lead_deliveries WHERE org_id = ${orgId} AND kind = 'reminder'`;
      assert.include(delivery?.body, "Reminder: Check the samples. This was due at 8:00 am.");
      assert.deepStrictEqual(
        yield* sql`SELECT reason FROM kin_offline_skips WHERE org_id = ${orgId}`,
        [{ reason: "time_passed" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT body FROM kin_messages WHERE body LIKE 'Skipped %'`,
        [{ body: 'Skipped "Open PRs digest": it was due too long ago to run now.' }],
      );
    }).pipe(Effect.provide(dependencies)),
);

it.effect("task retries at 1, 2 and 4 minutes across drain restarts, then skips at two hours", () =>
  Effect.gen(function* () {
    yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* (yield* TriggerService.KinTriggerService).syncItem(task);
    yield* TestClock.setTime(taskAt);
    yield* wakeClock;
    yield* sql`CREATE TEMP TRIGGER fail_task BEFORE INSERT ON kin_lead_deliveries
      BEGIN SELECT RAISE(ABORT, 'fixture task failure'); END`;
    let at = taskAt;
    for (const [index, rest] of [1, 2, 4].entries()) {
      yield* TestClock.setTime(at);
      yield* drain;
      at += rest * MINUTE_MS;
      const retry = [{ attempts: index + 1, retryAt: at, outcome: null }];
      assert.deepStrictEqual(yield* settled, retry);
      yield* TestClock.setTime(at - 1);
      yield* drain;
      assert.deepStrictEqual(yield* settled, retry);
    }
    yield* TestClock.setTime(taskAt + 2 * HOUR_MS + 1);
    yield* drain;
    assert.lengthOf(yield* queued, 0);
    assert.deepStrictEqual(yield* settled, [
      {
        attempts: 3,
        retryAt: null,
        outcome: '{"outcome":"skipped","reason":"it was due too long ago to run now."}',
      },
    ]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("leaves a fire with no matching kind for the old drains", () =>
  Effect.gen(function* () {
    yield* setup();
    yield* (yield* TriggerService.KinTriggerService).syncItem({ ...reminder, on_due: "ask" });
    yield* TestClock.setTime(remindAt);
    yield* wakeClock;
    yield* drain;
    assert.deepStrictEqual(yield* settled, [{ attempts: 0, retryAt: null, outcome: null }]);
    const sql = yield* SqlClient.SqlClient;
    assert.lengthOf(yield* sql`SELECT 1 FROM kin_trigger_inbox WHERE consumed_at IS NULL`, 1);
    assert.lengthOf(yield* queued, 0);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("runs a legacy Run now tap once even when its schedule is paused", () =>
  Effect.gen(function* () {
    yield* setup();
    yield* (yield* TriggerService.KinTriggerService).syncItem(task);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_scheduled_tasks SET paused = 1, run_now_at = ${start}
      WHERE org_id = ${orgId} AND item_id = ${task.id}`;
    yield* TestClock.setTime(start + 3 * HOUR_MS);
    yield* drain;
    yield* drain;
    assert.lengthOf(yield* queued, 1);
    assert.deepStrictEqual(yield* settled, [
      { attempts: 0, retryAt: null, outcome: '{"outcome":"queued"}' },
    ]);
    assert.deepStrictEqual(
      yield* sql`SELECT run_now_at FROM kin_scheduled_tasks WHERE item_id = ${task.id}`,
      [{ run_now_at: null }],
    );
  }).pipe(Effect.provide(dependencies)),
);
