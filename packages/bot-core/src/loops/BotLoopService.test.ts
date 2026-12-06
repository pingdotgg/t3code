import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { BotId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  computeNextTriggerRunAt,
  layer as botLoopLayer,
  BotLoopService,
} from "./BotLoopService.ts";

const botA = "bot-a" as BotId;
const botB = "bot-b" as BotId;
const projectA = "project-a" as ProjectId;
const threadA = "thread-a" as ThreadId;

// 2026-01-05 is a Monday (getUTCDay() === 1).
const monday = "2026-01-05T09:00:00.000Z";

const testLayer = () =>
  botLoopLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeCrypto.layerSecureRandom,
        NodeSqliteClient.layer({ filename: ":memory:" }),
      ),
    ),
  );

describe("computeNextTriggerRunAt", () => {
  it("advances interval triggers by everyMinutes", () => {
    assert.strictEqual(
      computeNextTriggerRunAt({ kind: "interval", everyMinutes: 30, fromIso: monday }),
      "2026-01-05T09:30:00.000Z",
    );
    assert.isNull(
      computeNextTriggerRunAt({ kind: "interval", everyMinutes: null, fromIso: monday }),
    );
  });

  it("schedules fixed_time triggers in UTC with an optional weekday filter", () => {
    assert.strictEqual(
      computeNextTriggerRunAt({ kind: "fixed_time", timeOfDay: "10:30", fromIso: monday }),
      "2026-01-05T10:30:00.000Z",
    );
    assert.strictEqual(
      computeNextTriggerRunAt({
        kind: "fixed_time",
        timeOfDay: "10:30",
        fromIso: "2026-01-05T10:30:00.000Z",
      }),
      "2026-01-06T10:30:00.000Z",
    );
    // Monday 09:00 with weekends only (0 = Sunday, 6 = Saturday) lands on Saturday.
    assert.strictEqual(
      computeNextTriggerRunAt({
        kind: "fixed_time",
        timeOfDay: "08:00",
        weekdays: [0, 6],
        fromIso: monday,
      }),
      "2026-01-10T08:00:00.000Z",
    );
    assert.isNull(
      computeNextTriggerRunAt({ kind: "fixed_time", timeOfDay: "25:00", fromIso: monday }),
    );
    assert.isNull(computeNextTriggerRunAt({ kind: "webhook", fromIso: monday }));
    assert.isNull(computeNextTriggerRunAt({ kind: "worker_milestone", fromIso: monday }));
  });
});

describe("BotLoopService", () => {
  it.effect("validates kind-specific fields and supports trigger CRUD", () =>
    Effect.gen(function* () {
      const loops = yield* BotLoopService;

      const missingInterval = yield* Effect.flip(
        loops.createTrigger({
          botId: botA,
          name: "standup",
          kind: "interval",
          prompt: "run standup",
        }),
      );
      assert.strictEqual(missingInterval._tag, "BotLoopValidationError");

      const badTime = yield* Effect.flip(
        loops.createTrigger({
          botId: botA,
          name: "daily",
          kind: "fixed_time",
          prompt: "digest",
          timeOfDay: "9am",
        }),
      );
      assert.strictEqual(badTime._tag, "BotLoopValidationError");

      const missingKey = yield* Effect.flip(
        loops.createTrigger({
          botId: botA,
          name: "hook",
          kind: "webhook",
          prompt: "react",
        }),
      );
      assert.strictEqual(missingKey._tag, "BotLoopValidationError");

      const trigger = yield* loops.createTrigger({
        botId: botA,
        name: "standup",
        kind: "interval",
        prompt: "run standup",
        everyMinutes: 45,
        cooldownSeconds: 60,
      });
      assert.strictEqual(trigger.botId, botA);
      assert.isTrue(trigger.enabled);
      assert.isNotNull(trigger.nextRunAt);
      assert.strictEqual(trigger.cooldownSeconds, 60);

      yield* loops.createTrigger({
        botId: botB,
        name: "other bot",
        kind: "worker_milestone",
        prompt: "watch workers",
      });
      const listA = yield* loops.listTriggers({ botId: botA });
      assert.strictEqual(listA.triggers.length, 1);
      const listAll = yield* loops.listTriggers({});
      assert.strictEqual(listAll.triggers.length, 2);

      const disabled = yield* loops.updateTrigger({ triggerId: trigger.id, enabled: false });
      assert.isFalse(disabled.enabled);
      assert.isNull(disabled.nextRunAt);
      const reenabled = yield* loops.updateTrigger({ triggerId: trigger.id, enabled: true });
      assert.isNotNull(reenabled.nextRunAt);
      const renamed = yield* loops.updateTrigger({ triggerId: trigger.id, name: "standup v2" });
      assert.strictEqual(renamed.name, "standup v2");

      const updateMissing = yield* Effect.flip(
        loops.updateTrigger({ triggerId: trigger.id, everyMinutes: null }),
      );
      assert.strictEqual(updateMissing._tag, "BotLoopValidationError");

      yield* loops.deleteTrigger({ triggerId: trigger.id });
      const afterDelete = yield* loops.listTriggers({ botId: botA });
      assert.strictEqual(afterDelete.triggers.length, 0);
      const deleteMissing = yield* Effect.flip(loops.deleteTrigger({ triggerId: trigger.id }));
      assert.strictEqual(deleteMissing._tag, "BotLoopNotFoundError");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("claims due triggers with cooldown and daily budget enforcement", () =>
    Effect.gen(function* () {
      const loops = yield* BotLoopService;
      const trigger = yield* loops.createTrigger({
        botId: botA,
        name: "standup",
        kind: "interval",
        prompt: "run standup",
        everyMinutes: 1,
        cooldownSeconds: 3600,
      });
      const firstDueAt = trigger.nextRunAt;
      assert.isNotNull(firstDueAt);

      const firstClaim = yield* loops.claimDueTriggers({
        nowIso: firstDueAt ?? monday,
        maxRunsPerDayByBot: () => 10,
      });
      assert.strictEqual(firstClaim.length, 1);
      assert.strictEqual(firstClaim[0]?.run.status, "started");
      assert.strictEqual(firstClaim[0]?.run.triggerId, trigger.id);
      assert.strictEqual(firstClaim[0]?.trigger.lastTriggeredAt, firstDueAt);

      // Due again one minute later, but the one-hour cooldown blocks it.
      const cooldownDueAt = firstClaim[0]?.trigger.nextRunAt;
      assert.isNotNull(cooldownDueAt);
      const cooldownClaim = yield* loops.claimDueTriggers({
        nowIso: cooldownDueAt ?? monday,
        maxRunsPerDayByBot: () => 10,
      });
      assert.strictEqual(cooldownClaim.length, 0);
      const runsAfterCooldown = yield* loops.listLoopRuns({ botId: botA });
      assert.deepEqual(runsAfterCooldown.runs.map((run) => run.status).sort(), [
        "skipped_cooldown",
        "started",
      ]);
      const cooldownTrigger = (yield* loops.listTriggers({ botId: botA })).triggers[0];
      assert.isNotNull(cooldownTrigger?.nextRunAt);
      assert.notStrictEqual(cooldownTrigger?.nextRunAt, cooldownDueAt);

      // A second bot with a daily budget of one skips its second due run.
      const budgetTrigger = yield* loops.createTrigger({
        botId: botB,
        name: "budgeted",
        kind: "interval",
        prompt: "spend carefully",
        everyMinutes: 1,
      });
      const budgetFirstDue = budgetTrigger.nextRunAt ?? monday;
      const budgetFirst = yield* loops.claimDueTriggers({
        nowIso: budgetFirstDue,
        maxRunsPerDayByBot: () => 1,
      });
      assert.strictEqual(budgetFirst.length, 1);
      const budgetSecondDue =
        (yield* loops.listTriggers({ botId: botB })).triggers[0]?.nextRunAt ?? monday;
      const budgetSecond = yield* loops.claimDueTriggers({
        nowIso: budgetSecondDue,
        maxRunsPerDayByBot: () => 1,
      });
      assert.strictEqual(budgetSecond.length, 0);
      const budgetRuns = yield* loops.listLoopRuns({ botId: botB });
      assert.deepEqual(budgetRuns.runs.map((run) => run.status).sort(), [
        "skipped_budget",
        "started",
      ]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("fires webhook triggers once per key with cooldown, budget, and disabled states", () =>
    Effect.gen(function* () {
      const loops = yield* BotLoopService;
      const trigger = yield* loops.createTrigger({
        botId: botA,
        name: "hook",
        kind: "webhook",
        prompt: "react",
        webhookKey: "hook-key-1",
        cooldownSeconds: 600,
      });

      const duplicateKey = yield* Effect.flip(
        loops.createTrigger({
          botId: botA,
          name: "hook clone",
          kind: "webhook",
          prompt: "react again",
          webhookKey: "hook-key-1",
        }),
      );
      assert.strictEqual(duplicateKey._tag, "BotLoopStorageError");

      const started = yield* loops.triggerWebhook({
        webhookKey: "hook-key-1",
        nowIso: monday,
        maxRunsPerDay: 10,
      });
      assert.strictEqual(started.status, "started");
      assert.strictEqual(started.run?.status, "started");
      assert.strictEqual(started.trigger.lastTriggeredAt, monday);

      const cooledDown = yield* loops.triggerWebhook({
        webhookKey: "hook-key-1",
        nowIso: "2026-01-05T09:05:00.000Z",
        maxRunsPerDay: 10,
      });
      assert.strictEqual(cooledDown.status, "skipped_cooldown");
      assert.strictEqual(cooledDown.run?.status, "skipped_cooldown");

      const overBudget = yield* loops.triggerWebhook({
        webhookKey: "hook-key-1",
        nowIso: "2026-01-05T10:30:00.000Z",
        maxRunsPerDay: 1,
      });
      assert.strictEqual(overBudget.status, "skipped_budget");

      yield* loops.updateTrigger({ triggerId: trigger.id, enabled: false });
      const disabled = yield* loops.triggerWebhook({
        webhookKey: "hook-key-1",
        nowIso: "2026-01-05T11:00:00.000Z",
        maxRunsPerDay: 10,
      });
      assert.strictEqual(disabled.status, "disabled");
      assert.isNull(disabled.run);

      const missing = yield* Effect.flip(
        loops.triggerWebhook({
          webhookKey: "unknown-key",
          nowIso: monday,
          maxRunsPerDay: 10,
        }),
      );
      assert.strictEqual(missing._tag, "BotLoopNotFoundError");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("tracks workers and deduplicates terminal and approval callbacks", () =>
    Effect.gen(function* () {
      const loops = yield* BotLoopService;
      const workerA = yield* loops.trackWorkerThread({
        botId: botA,
        workerThreadId: threadA,
        projectId: projectA,
        purpose: "build feature x",
      });
      assert.strictEqual(workerA.state, "running");
      assert.isNull(workerA.callbackDeliveredAt);
      yield* loops.trackWorkerThread({
        botId: botB,
        workerThreadId: threadA,
        purpose: "same thread, other bot",
      });

      const active = yield* loops.listTrackedWorkers({ activeOnly: true });
      assert.strictEqual(active.length, 2);

      // Non-actionable milestone: state updates but no callbacks are delivered.
      const runningAgain = yield* loops.recordWorkerMilestone({
        workerThreadId: threadA,
        state: "running",
        summary: "still going",
        nowIso: monday,
      });
      assert.strictEqual(runningAgain.length, 0);

      const waiting = yield* loops.recordWorkerMilestone({
        workerThreadId: threadA,
        state: "waiting_approval",
        summary: "needs approval to deploy",
        nowIso: monday,
      });
      assert.strictEqual(waiting.length, 2);
      assert.strictEqual(waiting[0]?.callbackDeliveredAt, monday);

      // Duplicate approval milestone for the same state must not re-deliver.
      const waitingDupe = yield* loops.recordWorkerMilestone({
        workerThreadId: threadA,
        state: "waiting_approval",
        summary: "needs approval to deploy",
        nowIso: "2026-01-05T09:05:00.000Z",
      });
      assert.strictEqual(waitingDupe.length, 0);

      // A new terminal state is a fresh callback even after approval was delivered.
      const completed = yield* loops.recordWorkerMilestone({
        workerThreadId: threadA,
        state: "completed",
        summary: "shipped",
        nowIso: "2026-01-05T09:10:00.000Z",
      });
      assert.strictEqual(completed.length, 2);
      const completedDupe = yield* loops.recordWorkerMilestone({
        workerThreadId: threadA,
        state: "completed",
        summary: "shipped",
        nowIso: "2026-01-05T09:11:00.000Z",
      });
      assert.strictEqual(completedDupe.length, 0);

      const activeAfterDone = yield* loops.listTrackedWorkers({ activeOnly: true });
      assert.strictEqual(activeAfterDone.length, 0);
      const forBotA = yield* loops.listTrackedWorkers({ botId: botA });
      assert.strictEqual(forBotA.length, 1);
      assert.strictEqual(forBotA[0]?.state, "completed");
      assert.strictEqual(forBotA[0]?.lastSummary, "shipped");

      // Re-tracking the same thread resets it for a fresh run.
      const retracked = yield* loops.trackWorkerThread({
        botId: botA,
        workerThreadId: threadA,
        projectId: projectA,
        purpose: "build feature y",
      });
      assert.strictEqual(retracked.state, "running");
      assert.isNull(retracked.callbackDeliveredAt);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("finishes loop runs and lists them newest first", () =>
    Effect.gen(function* () {
      const loops = yield* BotLoopService;
      const trigger = yield* loops.createTrigger({
        botId: botA,
        name: "standup",
        kind: "interval",
        prompt: "run standup",
        everyMinutes: 1,
      });
      const claimed = yield* loops.claimDueTriggers({
        nowIso: trigger.nextRunAt ?? monday,
        maxRunsPerDayByBot: () => 10,
      });
      const run = claimed[0]?.run;
      assert.isNotNull(run);
      if (run === undefined) return;

      const finished = yield* loops.finishLoopRun({
        runId: run.id,
        status: "completed",
        summary: "standup posted",
        notifiedUser: true,
        finishedAt: "2026-01-05T09:02:00.000Z",
      });
      assert.strictEqual(finished.status, "completed");
      assert.strictEqual(finished.summary, "standup posted");
      assert.isTrue(finished.notifiedUser);
      assert.strictEqual(finished.finishedAt, "2026-01-05T09:02:00.000Z");

      const runs = yield* loops.listLoopRuns({ botId: botA });
      assert.strictEqual(runs.runs.length, 1);
      assert.strictEqual(runs.runs[0]?.id, run.id);

      const missing = yield* Effect.flip(
        loops.finishLoopRun({
          runId: run.id.replace(/.$/, "z") as typeof run.id,
          status: "failed",
          summary: null,
          notifiedUser: false,
        }),
      );
      assert.strictEqual(missing._tag, "BotLoopNotFoundError");
    }).pipe(Effect.provide(testLayer())),
  );
});
