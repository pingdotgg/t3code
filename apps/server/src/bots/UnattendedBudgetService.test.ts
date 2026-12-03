// TARGET: apps/server/src/bots/UnattendedBudgetService.test.ts — COMPLETE VERBATIM REPLACEMENT
//
// Real service, real files in a tmp dir, no mocks of the thing under test.
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { BotId, DEFAULT_UNATTENDED_WORK_PROFILE } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import {
  layer as budgetLayer,
  UnattendedBudgetService,
  type UnattendedBudgetServiceShape,
} from "./UnattendedBudgetService.ts";

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-01-05T12:00:00.000Z");
const BOT = BotId.make("night-watch");

const profile = (over: Record<string, unknown> = {}) => ({
  ...DEFAULT_UNATTENDED_WORK_PROFILE,
  enabled: true,
  ...over,
});

const withService = <A, E>(
  body: (service: UnattendedBudgetServiceShape, baseDir: string) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-budget-" });
    const testLayer = budgetLayer.pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );
    return yield* Effect.gen(function* () {
      const service = yield* UnattendedBudgetService;
      return yield* body(service, baseDir);
    }).pipe(Effect.provide(testLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const acquire = (
  service: UnattendedBudgetServiceShape,
  input: {
    readonly profile: ReturnType<typeof profile>;
    readonly runKey: string;
    readonly nowMs: number;
    readonly botId?: BotId;
  },
) =>
  service.tryAcquireRunSlot({
    botId: input.botId ?? BOT,
    profile: input.profile,
    runKey: input.runKey,
    nowMs: input.nowMs,
    providerReportsCost: false,
  });

it.effect("admission is atomic: the run is counted the moment it is admitted", () =>
  withService((service) =>
    Effect.gen(function* () {
      const tight = profile({ maxRunsPerDay: 2, maxConcurrentRuns: 10 });
      const first = yield* acquire(service, { profile: tight, runKey: "run-1", nowMs: NOW });
      const second = yield* acquire(service, { profile: tight, runKey: "run-2", nowMs: NOW });
      expect(first.allowed).toBe(true);
      expect(second.allowed).toBe(true);
      // No separate record step: both runs already count toward the window.
      const third = yield* acquire(service, { profile: tight, runKey: "run-3", nowMs: NOW });
      expect(third.allowed).toBe(false);
      expect(third.code).toBe("max_runs_reached");
    }),
  ),
);

it.effect("a denied admission records nothing", () =>
  withService((service) =>
    Effect.gen(function* () {
      const tight = profile({ maxRunsPerDay: 3, maxConcurrentRuns: 1 });
      yield* acquire(service, { profile: tight, runKey: "run-1", nowMs: NOW });
      // run-1 still holds the only slot, so run-2 is denied on concurrency.
      const denied = yield* acquire(service, { profile: tight, runKey: "run-2", nowMs: NOW });
      expect(denied.allowed).toBe(false);
      expect(denied.code).toBe("max_concurrency_reached");
      // Refunding run-1 must leave the window completely empty: had the denial
      // been recorded, one timestamp would still count here.
      yield* service.recordRunAbandoned({ botId: BOT, runKey: "run-1" });
      const verdict = yield* service.checkBudget({
        botId: BOT,
        profile: tight,
        nowMs: NOW,
        providerReportsCost: false,
      });
      expect(verdict.allowed).toBe(true);
      expect(verdict.remainingRunsToday).toBe(3);
    }),
  ),
);

it.effect("re-admission of the same run key is idempotent, even over an exhausted budget", () =>
  withService((service) =>
    Effect.gen(function* () {
      const tight = profile({ maxRunsPerDay: 1, maxConcurrentRuns: 10 });
      yield* acquire(service, { profile: tight, runKey: "run-1", nowMs: NOW });
      // A retried dispatch of the same occurrence re-enters with the same key:
      // admitted without double-counting, even though the window is now full.
      const retry = yield* acquire(service, { profile: tight, runKey: "run-1", nowMs: NOW + 1000 });
      expect(retry.allowed).toBe(true);
      // And it really was counted once: after finishing, a different run is still denied.
      yield* service.recordRunFinished({ botId: BOT, runKey: "run-1" });
      const verdict = yield* service.checkBudget({
        botId: BOT,
        profile: tight,
        nowMs: NOW + 2000,
        providerReportsCost: false,
      });
      expect(verdict.allowed).toBe(false);
      expect(verdict.code).toBe("max_runs_reached");
    }),
  ),
);

it.effect("enforces maxConcurrentRuns and releases the slot when a run finishes", () =>
  withService((service) =>
    Effect.gen(function* () {
      const tight = profile({ maxConcurrentRuns: 1 });
      yield* acquire(service, { profile: tight, runKey: "run-1", nowMs: NOW });
      const blocked = yield* acquire(service, { profile: tight, runKey: "run-2", nowMs: NOW });
      expect(blocked.allowed).toBe(false);
      expect(blocked.code).toBe("max_concurrency_reached");

      yield* service.recordRunFinished({ botId: BOT, runKey: "run-1" });
      const released = yield* acquire(service, { profile: tight, runKey: "run-2", nowMs: NOW });
      expect(released.allowed).toBe(true);
    }),
  ),
);

it.effect("recordRunAbandoned refunds both the slot and the window timestamp", () =>
  withService((service) =>
    Effect.gen(function* () {
      const tight = profile({ maxRunsPerDay: 1, maxConcurrentRuns: 1 });
      yield* acquire(service, { profile: tight, runKey: "run-1", nowMs: NOW });
      // The dispatch never happened: the occurrence must not consume anything.
      yield* service.recordRunAbandoned({ botId: BOT, runKey: "run-1" });
      const verdict = yield* service.checkBudget({
        botId: BOT,
        profile: tight,
        nowMs: NOW,
        providerReportsCost: false,
      });
      expect(verdict.allowed).toBe(true);
      expect(verdict.remainingRunsToday).toBe(1);
    }),
  ),
);

it.effect("recordRunFinished keeps the window timestamp (the run really happened)", () =>
  withService((service) =>
    Effect.gen(function* () {
      const tight = profile({ maxRunsPerDay: 1, maxConcurrentRuns: 1 });
      yield* acquire(service, { profile: tight, runKey: "run-1", nowMs: NOW });
      yield* service.recordRunFinished({ botId: BOT, runKey: "run-1" });
      const verdict = yield* service.checkBudget({
        botId: BOT,
        profile: tight,
        nowMs: NOW,
        providerReportsCost: false,
      });
      expect(verdict.allowed).toBe(false);
      expect(verdict.code).toBe("max_runs_reached");
    }),
  ),
);

it.effect("prunes timestamps older than 24 hours on the next admission", () =>
  withService((service) =>
    Effect.gen(function* () {
      yield* acquire(service, {
        profile: profile({ maxConcurrentRuns: 10 }),
        runKey: "old",
        nowMs: NOW - 25 * HOUR,
      });
      yield* service.recordRunFinished({ botId: BOT, runKey: "old" });
      const verdict = yield* acquire(service, {
        profile: profile({ maxRunsPerDay: 2, maxConcurrentRuns: 10 }),
        runKey: "new",
        nowMs: NOW,
      });
      expect(verdict.allowed).toBe(true);
      // The 25h-old run fell out of the rolling window, so nothing in the
      // window counts against the cap. The verdict is evaluated before the
      // new admission is recorded, hence both runs remain.
      expect(verdict.remainingRunsToday).toBe(2);
    }),
  ),
);

it.effect("persists the ledger across a service reload", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-budget-" });
    const testLayer = budgetLayer.pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* UnattendedBudgetService;
      yield* acquire(service, {
        profile: profile({ maxConcurrentRuns: 10 }),
        runKey: "run-1",
        nowMs: NOW,
      });
    }).pipe(Effect.provide(testLayer), Effect.scoped);
    // A fresh instance of the layer reads the same files back.
    yield* Effect.gen(function* () {
      const service = yield* UnattendedBudgetService;
      const verdict = yield* service.checkBudget({
        botId: BOT,
        profile: profile({ maxRunsPerDay: 1, maxConcurrentRuns: 10 }),
        nowMs: NOW,
        providerReportsCost: false,
      });
      expect(verdict.allowed).toBe(false);
      expect(verdict.code).toBe("max_runs_reached");
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports the honest cost notice when the provider cannot measure dollars", () =>
  withService((service) =>
    Effect.gen(function* () {
      const verdict = yield* service.checkBudget({
        botId: BOT,
        profile: profile({ maxConcurrentRuns: 10 }),
        nowMs: NOW,
        providerReportsCost: false,
      });
      expect(verdict.costBudgetNotice).toContain("does not report reliable dollar cost");
    }),
  ),
);

it.effect("a crash-leftover slot expires after maxDurationMinutes as a backstop", () =>
  withService((service) =>
    Effect.gen(function* () {
      const tight = profile({ maxConcurrentRuns: 1, maxDurationMinutes: 15 });
      yield* acquire(service, { profile: tight, runKey: "run-1", nowMs: NOW });
      const blocked = yield* service.checkBudget({
        botId: BOT,
        profile: tight,
        nowMs: NOW + 5 * 60_000,
        providerReportsCost: false,
      });
      expect(blocked.allowed).toBe(false);
      expect(blocked.code).toBe("max_concurrency_reached");

      // The run never finished and the server never interrupted it (crash):
      // 15 minutes later the slot no longer blocks.
      const expired = yield* service.checkBudget({
        botId: BOT,
        profile: tight,
        nowMs: NOW + 15 * 60_000,
        providerReportsCost: false,
      });
      expect(expired.allowed).toBe(true);
    }),
  ),
);

it.effect("a corrupt ledger fails closed: admission is refused with a visible error", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-budget-" });
    const ledgerDir = `${baseDir}/unattended-budgets`;
    yield* fs.makeDirectory(ledgerDir, { recursive: true });
    yield* fs.writeFileString(`${ledgerDir}/night-watch.json`, "this is not json");
    const testLayer = budgetLayer.pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* UnattendedBudgetService;
      const failure = yield* acquire(service, {
        profile: profile({ maxConcurrentRuns: 10 }),
        runKey: "run-1",
        nowMs: NOW,
      }).pipe(Effect.flip);
      expect(failure.message).toContain("could not be read");
      // The read path fails closed the same way.
      const checkFailure = yield* service
        .checkBudget({
          botId: BOT,
          profile: profile(),
          nowMs: NOW,
          providerReportsCost: false,
        })
        .pipe(Effect.flip);
      expect(checkFailure.message).toContain("could not be read");
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a legacy ledger with activeRunKeys reads those slots as expired", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-budget-" });
    const ledgerDir = `${baseDir}/unattended-budgets`;
    yield* fs.makeDirectory(ledgerDir, { recursive: true });
    yield* fs.writeFileString(
      `${ledgerDir}/night-watch.json`,
      JSON.stringify({
        id: "night-watch",
        runTimestampsMs: [],
        activeRunKeys: ["run-legacy"],
      }),
    );
    const testLayer = budgetLayer.pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* UnattendedBudgetService;
      const verdict = yield* service.checkBudget({
        botId: BOT,
        profile: profile({ maxConcurrentRuns: 1 }),
        nowMs: NOW,
        providerReportsCost: false,
      });
      // Started-at is unknown, so the slot reads as long expired rather than blocking forever.
      expect(verdict.allowed).toBe(true);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("admissions of different bots do not interfere", () =>
  withService((service) =>
    Effect.gen(function* () {
      const tight = profile({ maxRunsPerDay: 1, maxConcurrentRuns: 1 });
      yield* acquire(service, { profile: tight, runKey: "run-1", nowMs: NOW });
      const other = yield* acquire(service, {
        profile: tight,
        runKey: "run-2",
        nowMs: NOW,
        botId: BotId.make("other-bot"),
      });
      expect(other.allowed).toBe(true);
    }),
  ),
);
