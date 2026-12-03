import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { KinChatId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { PersistenceDecodeError } from "../../persistence/Errors.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../durations.ts";
import * as Budget from "../lead/KinBudget.ts";
import * as LeadDelivery from "../lead/LeadDelivery.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import * as TriggerScheduler from "../triggers/KinTriggerScheduler.ts";
import * as TriggerService from "../triggers/KinTriggerService.ts";
import { fixture, item, orgId, seed } from "../triggers/routines.testkit.ts";
import { scheduledTaskTriggerId } from "../widgets/scheduledTaskCard.ts";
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

const dependenciesOn = (sqlite = Sqlite.layerMemory) =>
  TriggerService.layer.pipe(
    Layer.provideMerge(LeadDelivery.layer),
    Layer.provideMerge(Budget.layer.pipe(Layer.provide(MemoryCache.layer))),
    Layer.provideMerge(fixture([reminder, task], { sqlite })),
  );

const dependencies = dependenciesOn();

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

const fireWarnings = () => {
  const warnings: unknown[] = [];
  const logger = Logger.layer(
    [
      Logger.make(({ message, logLevel }) => {
        if (String(message).startsWith("Kin handler could not process fire"))
          warnings.push({ message, logLevel });
      }),
    ],
    { mergeWithExisting: false },
  );
  return { warnings, logger };
};

const fireWarning = (fireId: string) => ({
  message: ["Kin handler could not process fire", { fireId }],
  logLevel: "Warn",
});

it.effect("an abort after act rolls back the wake and a restarted drain queues it once", () =>
  Effect.gen(function* () {
    yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* (yield* TriggerService.KinTriggerService).syncItem(reminder);
    yield* TestClock.setTime(remindAt);
    yield* wakeClock;
    yield* sql`CREATE TEMP TRIGGER abort_outcome BEFORE UPDATE OF outcome_json ON kin_trigger_inbox
      BEGIN SELECT RAISE(ABORT, 'cut between act and outcome'); END`;
    const { warnings, logger } = fireWarnings();
    const [fire] = yield* sql<{
      fireId: string;
    }>`SELECT fire_id AS "fireId" FROM kin_trigger_inbox`;
    yield* drain.pipe(Effect.provide(logger));
    assert.deepStrictEqual(warnings, [fireWarning(fire!.fireId)]);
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

it.effect("leaves undecodable rows open and still rings the company's reminder", () =>
  Effect.gen(function* () {
    yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* (yield* TriggerService.KinTriggerService).syncItem(reminder);
    yield* TestClock.setTime(remindAt);
    yield* wakeClock;
    yield* sql`INSERT INTO kin_trigger_inbox (fire_id, org_id, payload_json, received_at) VALUES
      ('bad-reminder', ${orgId}, '{"payload":{"subject":{"type":"deferral"}}}', 0),
      ('bad-json', ${orgId}, '{not JSON', 0),
      ('other-kind', ${orgId}, '{"payload":{"subject":{"type":"routine"}}}', 0)`;
    const { warnings, logger } = fireWarnings();
    yield* drain.pipe(Effect.provide(logger));
    assert.deepStrictEqual(warnings, [fireWarning("bad-json"), fireWarning("bad-reminder")]);
    assert.lengthOf(yield* queued, 1);
    assert.deepStrictEqual(
      yield* sql`SELECT fire_id AS "fireId" FROM kin_trigger_inbox WHERE consumed_at IS NULL
        ORDER BY fire_id`,
      [{ fireId: "bad-json" }, { fireId: "bad-reminder" }, { fireId: "other-kind" }],
    );
  }).pipe(Effect.provide(dependencies)),
);

const stageTap = Effect.fn("test.stageTaskTap")(function* () {
  yield* (yield* TriggerService.KinTriggerService).syncItem(task);
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE kin_scheduled_tasks SET run_now_at = ${start}
    WHERE org_id = ${orgId} AND item_id = ${task.id}`;
});

const failDelivery = Effect.fn("test.failTaskDelivery")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TEMP TRIGGER fail_task BEFORE INSERT ON kin_lead_deliveries
    BEGIN SELECT RAISE(ABORT, 'fixture task failure'); END`;
});

const tapMarker = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) =>
    sql`SELECT run_now_at FROM kin_scheduled_tasks WHERE org_id = ${orgId} AND item_id = ${task.id}`,
);
const noticeLines = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) =>
    sql`SELECT body FROM kin_messages WHERE org_id = ${orgId} AND message_id LIKE 'kin-run-skipped:%'`,
);

it.effect("settles the staged tap without launching a native replacement", () =>
  Effect.gen(function* () {
    yield* setup();
    yield* stageTap();
    yield* failDelivery();
    yield* drain;
    assert.deepStrictEqual(yield* settled, [
      { attempts: 1, retryAt: start + MINUTE_MS, outcome: null },
    ]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_schedules (task_id, org_id, schedule_id, agent_id, chat_id,
      source_event, said_by, audience, content_sha256, inbox_thread_id, created_at, updated_at)
      VALUES ('native-task', ${orgId}, ${task.id}, 'lead-a', 'chat-a',
        'source', 'owner', 'owner_only', 'content', 'thread', 0, 0)`;
    yield* TestClock.adjust("1 minute");
    yield* drain;
    assert.lengthOf(yield* queued, 0);
    assert.deepStrictEqual(yield* tapMarker, [{ run_now_at: null }]);
    assert.deepStrictEqual(yield* settled, [
      {
        attempts: 1,
        retryAt: null,
        outcome: '{"outcome":"skipped","reason":"the task now has a native schedule."}',
      },
    ]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("runs a legacy tap without lifting the automatic timer's retirement hold", () =>
  Effect.gen(function* () {
    yield* setup();
    yield* stageTap();
    const sql = yield* SqlClient.SqlClient;
    const triggerId = scheduledTaskTriggerId(task.id);
    yield* TestClock.setTime(taskAt);
    yield* wakeClock;
    yield* sql`INSERT INTO kin_retirement_holds (org_id, agent_id, kind, target_id, held_at)
      VALUES (${orgId}, 'retired-agent', 'trigger', ${triggerId}, ${taskAt})`;
    yield* drain;
    assert.lengthOf(yield* queued, 1);
    assert.deepStrictEqual(yield* tapMarker, [{ run_now_at: null }]);
    assert.lengthOf(yield* sql`SELECT 1 FROM kin_trigger_inbox WHERE consumed_at IS NULL`, 1);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("settles a permanent task failure once and posts the existing notice", () =>
  Effect.gen(function* () {
    yield* setup();
    yield* (yield* TriggerService.KinTriggerService).syncItem(task);
    yield* TestClock.setTime(taskAt);
    yield* wakeClock;
    const delivery = yield* LeadDelivery.KinLeadDelivery;
    const failing = drain.pipe(
      Effect.provideService(LeadDelivery.KinLeadDelivery, {
        ...delivery,
        handOff: () =>
          Effect.fail(
            new LeadDelivery.KinLeadDeliveryError({
              orgId,
              cause: new PersistenceDecodeError({ operation: "test.delivery", issue: "fixture" }),
            }),
          ),
      }),
    );
    yield* failing;
    yield* TestClock.adjust("15 minutes");
    yield* failing;
    assert.lengthOf(yield* queued, 0);
    assert.deepStrictEqual(yield* settled, [
      {
        attempts: 1,
        retryAt: null,
        outcome: '{"outcome":"failed","reason":"invalid data"}',
      },
    ]);
    assert.deepStrictEqual(yield* noticeLines, [
      { body: 'Lead couldn\'t finish "Open PRs digest" this time.' },
    ]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("an unrecoverable Run now tap clears at the give-up window and posts once", () =>
  Effect.gen(function* () {
    yield* setup();
    yield* stageTap();
    yield* failDelivery();
    yield* drain;
    yield* TestClock.setTime(start + DAY_MS);
    yield* drain;
    assert.deepStrictEqual(yield* settled, [
      { attempts: 2, retryAt: start + DAY_MS + 1, outcome: null },
    ]);
    yield* TestClock.adjust("1 millis");
    yield* drain;
    yield* drain;
    assert.lengthOf(yield* queued, 0);
    assert.deepStrictEqual(yield* tapMarker, [{ run_now_at: null }]);
    assert.deepStrictEqual(yield* settled, [
      {
        attempts: 3,
        retryAt: null,
        outcome: '{"outcome":"failed","reason":"time passed"}',
      },
    ]);
    assert.deepStrictEqual(yield* noticeLines, [
      { body: 'Skipped "Open PRs digest": it was due too long ago to run now.' },
    ]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("a failed outcome write does not stall the next fire in the same tick", () =>
  Effect.gen(function* () {
    yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* (yield* TriggerService.KinTriggerService).syncItem(reminder);
    yield* TestClock.setTime(remindAt);
    yield* wakeClock;
    yield* stageTap();
    yield* sql`CREATE TEMP TRIGGER abort_tap_outcome BEFORE UPDATE OF outcome_json ON kin_trigger_inbox
      WHEN OLD.fire_id LIKE '%:now:%' BEGIN SELECT RAISE(ABORT, 'tap outcome failure'); END`;
    yield* drain;
    assert.lengthOf(yield* queued, 1);
    assert.deepStrictEqual(
      yield* sql`SELECT json_extract(json, '$.subject.type') AS subject FROM kin_events
        WHERE org_id = ${orgId} AND tag = 'deferral.due'`,
      [{ subject: "reminder" }],
    );
    assert.deepStrictEqual(yield* tapMarker, [{ run_now_at: start }]);
  }).pipe(Effect.provide(dependencies)),
);

const stageReminder = Effect.gen(function* () {
  yield* setup();
  yield* (yield* TriggerService.KinTriggerService).syncItem(reminder);
  yield* TestClock.setTime(remindAt);
  yield* wakeClock;
});

const reminderFailureLines = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) =>
    sql`SELECT chat_id AS chat, body FROM kin_messages WHERE body LIKE 'Reminder "%" did not run.'`,
);

it.effect("a reminder that succeeds on retry never tells the owner it failed", () =>
  Effect.gen(function* () {
    yield* stageReminder;
    yield* failDelivery();
    yield* drain;
    assert.deepStrictEqual(yield* reminderFailureLines, []);
    assert.deepStrictEqual(yield* settled, [
      { attempts: 1, retryAt: remindAt + MINUTE_MS, outcome: null },
    ]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TRIGGER fail_task`;
    yield* TestClock.adjust("1 minute");
    yield* drain;
    assert.deepStrictEqual(yield* reminderFailureLines, []);
    assert.lengthOf(yield* queued, 1);
    assert.deepStrictEqual(yield* settled, [
      { attempts: 1, retryAt: null, outcome: '{"outcome":"queued"}' },
    ]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("a final reminder failure and the owner's one notice survive a restart together", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "reminder-failure-" });
    const database = Sqlite.layerFromPath(path.join(dir, "state.sqlite")).pipe(
      Layer.provide(NodeServices.layer),
      Layer.orDie,
    );
    const runtime = dependenciesOn(database);
    yield* Effect.gen(function* () {
      yield* stageReminder;
      yield* failDelivery();
      yield* drain;
      assert.deepStrictEqual(yield* reminderFailureLines, []);
      yield* TestClock.setTime(remindAt + DAY_MS + 1);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TEMP TRIGGER abort_outcome BEFORE UPDATE OF outcome_json ON kin_trigger_inbox
        BEGIN SELECT RAISE(ABORT, 'cut before final failure and notice commit'); END`;
      yield* drain;
      assert.deepStrictEqual(yield* reminderFailureLines, []);
      assert.deepStrictEqual(yield* settled, [
        { attempts: 1, retryAt: remindAt + MINUTE_MS, outcome: null },
      ]);
    }).pipe(Effect.provide(runtime));

    const failed = [
      { attempts: 2, retryAt: null, outcome: '{"outcome":"failed","reason":"time passed"}' },
    ];
    const lines = [{ chat: "chat-a", body: 'Reminder "Check the samples" did not run.' }];
    yield* Effect.gen(function* () {
      yield* failDelivery();
      yield* drain;
      assert.deepStrictEqual(yield* settled, failed);
      assert.deepStrictEqual(yield* reminderFailureLines, lines);
    }).pipe(Effect.provide(runtime));
    yield* Effect.gen(function* () {
      yield* drain;
      assert.deepStrictEqual(yield* settled, failed);
      assert.deepStrictEqual(yield* reminderFailureLines, lines);
      assert.lengthOf(yield* queued, 0);
    }).pipe(Effect.provide(runtime));
  }).pipe(Effect.provide(NodeServices.layer)),
);
