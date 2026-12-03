import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, makeOccurrenceKey, type ScheduledTask } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { DowntimeRecoveryService, layer } from "./DowntimeRecoveryService.ts";

const isoOfMs = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const HOUR = 60 * 60 * 1000;
const NOW_MS = Date.parse("2026-01-10T12:00:00.000Z");

const task = (over: Record<string, unknown> = {}): ScheduledTask =>
  ({
    id: "task-1",
    title: "Nightly sync",
    projectId: "project-1",
    schedule: { type: "interval", everyMs: HOUR },
    ...over,
  }) as unknown as ScheduledTask;

const settingsLayer = (enabled: boolean) =>
  Layer.mock(ServerSettingsService)({
    getSettings: Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      botDowntimeRecoveryEnabled: enabled,
    }),
  });

const runNowCalls: Array<{ readonly id: string }> = [];
const scheduledTaskLayer = (threadId: string | null = "thread-1") =>
  Layer.mock(ScheduledTaskService)({
    runNow: (input) => {
      runNowCalls.push(input);
      return Effect.succeed({ threadId }) as never;
    },
  });

const harness = Effect.fnUntraced(function* (enabled: boolean) {
  const fileSystem = yield* FileSystem.FileSystem;
  const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "simplycode-recovery-" });
  const testLayer = layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provideMerge(settingsLayer(enabled)),
  );
  return { baseDir, testLayer };
});

it.effect("the flag being off records nothing for missed occurrences or interrupted runs", () =>
  Effect.gen(function* () {
    const { baseDir, testLayer } = yield* harness(false);
    yield* Effect.gen(function* () {
      const service = yield* DowntimeRecoveryService;
      yield* service.recordMissedOccurrence({
        task: task(),
        dueAtMs: NOW_MS - 2 * HOUR,
        nowMs: NOW_MS,
      });
      yield* service.recordInterruptedOnRestart({
        task: task(),
        startedAtIso: "2026-01-10T10:00:00.000Z",
        nowMs: NOW_MS,
      });
      const result = yield* service.list({ includeResolved: true });
      assert.deepStrictEqual(result.entries, []);
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const exists = yield* fileSystem
        .exists(path.join(baseDir, "recovery-ledger"))
        .pipe(Effect.orElseSucceed(() => false));
      // The folder may exist from the store, but no entry files were written either way.
      if (exists) {
        const entries = yield* fileSystem.readDirectory(path.join(baseDir, "recovery-ledger"));
        assert.deepStrictEqual(entries, []);
      }
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("missed occurrences collapse to one pending entry for the last occurrence", () =>
  Effect.gen(function* () {
    const { testLayer } = yield* harness(true);
    yield* Effect.gen(function* () {
      const service = yield* DowntimeRecoveryService;
      yield* service.recordMissedOccurrence({
        task: task(),
        dueAtMs: NOW_MS - 5 * HOUR,
        nowMs: NOW_MS,
      });
      const result = yield* service.list({});
      assert.equal(result.entries.length, 1);
      const [entry] = result.entries;
      assert.equal(entry?.status, "pending");
      assert.equal(entry?.missedCount, 5);
      assert.equal(entry?.reason, "server_offline");
      assert.equal(entry?.safeToAutoCatchUp, true);
      assert.equal(entry?.scheduledFor, isoOfMs(NOW_MS - HOUR));
      assert.equal(entry?.occurrenceKey, makeOccurrenceKey("task-1", isoOfMs(NOW_MS - HOUR)));
      assert.include(entry?.reasonDetail ?? "", "never the whole backlog");
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("recording the same occurrence twice is a no-op", () =>
  Effect.gen(function* () {
    const { testLayer } = yield* harness(true);
    yield* Effect.gen(function* () {
      const service = yield* DowntimeRecoveryService;
      const input = { task: task(), dueAtMs: NOW_MS - 2 * HOUR, nowMs: NOW_MS };
      yield* service.recordMissedOccurrence(input);
      yield* service.recordMissedOccurrence(input);
      yield* service.recordMissedOccurrence({ ...input, reason: "bot_disabled" });
      const result = yield* service.list({ includeResolved: true });
      assert.equal(result.entries.length, 1);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an occurrence outside the window is skipped and cannot be resumed", () =>
  Effect.gen(function* () {
    const { testLayer } = yield* harness(true);
    yield* Effect.gen(function* () {
      const service = yield* DowntimeRecoveryService;
      yield* service.recordMissedOccurrence({
        task: task({ schedule: { type: "once", runAt: "2026-01-01T00:00:00Z" } }),
        dueAtMs: NOW_MS - 30 * HOUR,
        nowMs: NOW_MS,
      });
      const result = yield* service.list({ includeResolved: true });
      assert.equal(result.entries.length, 1);
      const [entry] = result.entries;
      assert.equal(entry?.status, "skipped");
      assert.equal(entry?.reason, "outside_window");
      assert.equal(entry?.safeToAutoCatchUp, false);
      const resumed = yield* service
        .resume({ entryId: entry!.id })
        .pipe(Effect.provide(scheduledTaskLayer()), Effect.result);
      assert.isTrue(resumed._tag === "Failure");
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("interrupted on restart is pending, manual review, never auto catch-up", () =>
  Effect.gen(function* () {
    const { testLayer } = yield* harness(true);
    yield* Effect.gen(function* () {
      const service = yield* DowntimeRecoveryService;
      yield* service.recordInterruptedOnRestart({
        task: task(),
        startedAtIso: "2026-01-10T10:00:00.000Z",
        nowMs: NOW_MS,
      });
      const result = yield* service.list({});
      assert.equal(result.entries.length, 1);
      const [entry] = result.entries;
      assert.equal(entry?.reason, "server_restarted");
      assert.equal(entry?.safeToAutoCatchUp, false);
      assert.equal(entry?.status, "pending");
      assert.include(entry?.reasonDetail ?? "", "External actions may have started already");
      assert.equal(entry?.occurrenceKey, makeOccurrenceKey("task-1", "2026-01-10T10:00:00.000Z"));
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("resume runs once, persists resumed first, and rejects every later resume", () =>
  Effect.gen(function* () {
    runNowCalls.length = 0;
    const { testLayer } = yield* harness(true);
    yield* Effect.gen(function* () {
      const service = yield* DowntimeRecoveryService;
      yield* service.recordMissedOccurrence({
        task: task(),
        dueAtMs: NOW_MS - 2 * HOUR,
        nowMs: NOW_MS,
      });
      const [entry] = (yield* service.list({})).entries;
      assert.ok(entry);

      const resumed = yield* service
        .resume({ entryId: entry.id })
        .pipe(Effect.provide(scheduledTaskLayer("thread-9")));
      assert.equal(resumed.entry.status, "resumed");
      assert.equal(resumed.threadId, "thread-9");
      assert.equal(resumed.entry.threadId, "thread-9");
      assert.isNotNull(resumed.entry.resolvedAt);
      assert.equal(runNowCalls.length, 1);
      assert.equal(runNowCalls[0]?.id, "task-1");

      // A second resume - a double click, a retried request - is rejected and never re-runs.
      const again = yield* service
        .resume({ entryId: entry.id })
        .pipe(Effect.provide(scheduledTaskLayer()), Effect.result);
      assert.isTrue(again._tag === "Failure");
      assert.equal(runNowCalls.length, 1);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancel transitions pending to cancelled and blocks resume", () =>
  Effect.gen(function* () {
    runNowCalls.length = 0;
    const { testLayer } = yield* harness(true);
    yield* Effect.gen(function* () {
      const service = yield* DowntimeRecoveryService;
      yield* service.recordMissedOccurrence({
        task: task(),
        dueAtMs: NOW_MS - 2 * HOUR,
        nowMs: NOW_MS,
      });
      const [entry] = (yield* service.list({})).entries;
      assert.ok(entry);

      const cancelled = yield* service.cancel({ entryId: entry.id, reason: "Not needed." });
      assert.equal(cancelled.entry.status, "cancelled");
      assert.equal(cancelled.entry.reasonDetail, "Not needed.");
      assert.isNotNull(cancelled.entry.resolvedAt);

      const resumed = yield* service
        .resume({ entryId: entry.id })
        .pipe(Effect.provide(scheduledTaskLayer()), Effect.result);
      assert.isTrue(resumed._tag === "Failure");
      assert.equal(runNowCalls.length, 0);

      const again = yield* service.cancel({ entryId: entry.id }).pipe(Effect.result);
      assert.isTrue(again._tag === "Failure");
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("entries persist to disk as JSON under the recovery ledger", () =>
  Effect.gen(function* () {
    const { baseDir, testLayer } = yield* harness(true);
    yield* Effect.gen(function* () {
      const service = yield* DowntimeRecoveryService;
      yield* service.recordMissedOccurrence({
        task: task(),
        dueAtMs: NOW_MS - 2 * HOUR,
        nowMs: NOW_MS,
      });
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const files = yield* fileSystem.readDirectory(path.join(baseDir, "recovery-ledger"));
      assert.equal(files.filter((name) => name.endsWith(".json")).length, 1);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
