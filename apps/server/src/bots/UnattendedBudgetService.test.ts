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

it.effect("records run starts and enforces maxRunsPerDay within 24 hours", () =>
  withService((service) =>
    Effect.gen(function* () {
      const tight = profile({ maxRunsPerDay: 2, maxConcurrentRuns: 10 });
      yield* service.recordRunStarted({ botId: BOT, runKey: "run-1", nowMs: NOW - HOUR });
      yield* service.recordRunStarted({ botId: BOT, runKey: "run-2", nowMs: NOW });
      const exhausted = yield* service.checkBudget({
        botId: BOT,
        profile: tight,
        nowMs: NOW,
        providerReportsCost: false,
      });
      expect(exhausted.allowed).toBe(false);
      expect(exhausted.code).toBe("max_runs_reached");

      const fresh = yield* service.checkBudget({
        botId: BotId.make("other-bot"),
        profile: tight,
        nowMs: NOW,
        providerReportsCost: false,
      });
      expect(fresh.allowed).toBe(true);
    }),
  ),
);

it.effect("enforces maxConcurrentRuns and releases concurrency when a run finishes", () =>
  withService((service) =>
    Effect.gen(function* () {
      const tight = profile({ maxConcurrentRuns: 1 });
      yield* service.recordRunStarted({ botId: BOT, runKey: "run-1", nowMs: NOW });
      const blocked = yield* service.checkBudget({
        botId: BOT,
        profile: tight,
        nowMs: NOW,
        providerReportsCost: false,
      });
      expect(blocked.allowed).toBe(false);
      expect(blocked.code).toBe("max_concurrency_reached");

      yield* service.recordRunFinished({ botId: BOT, runKey: "run-1" });
      const released = yield* service.checkBudget({
        botId: BOT,
        profile: tight,
        nowMs: NOW,
        providerReportsCost: false,
      });
      expect(released.allowed).toBe(true);
    }),
  ),
);

it.effect("prunes timestamps older than 24 hours on the next start", () =>
  withService((service) =>
    Effect.gen(function* () {
      yield* service.recordRunStarted({ botId: BOT, runKey: "old", nowMs: NOW - 25 * HOUR });
      // The stale timestamp is pruned when the next start lands.
      yield* service.recordRunStarted({ botId: BOT, runKey: "new", nowMs: NOW });
      const verdict = yield* service.checkBudget({
        botId: BOT,
        profile: profile({ maxRunsPerDay: 2, maxConcurrentRuns: 10 }),
        nowMs: NOW,
        providerReportsCost: false,
      });
      expect(verdict.allowed).toBe(true);
      expect(verdict.remainingRunsToday).toBe(1);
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
      yield* service.recordRunStarted({ botId: BOT, runKey: "run-1", nowMs: NOW });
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

it.effect("an active slot auto-expires after maxDurationMinutes without a finish", () =>
  withService((service) =>
    Effect.gen(function* () {
      const tight = profile({ maxConcurrentRuns: 1, maxDurationMinutes: 15 });
      yield* service.recordRunStarted({ botId: BOT, runKey: "run-1", nowMs: NOW });
      const blocked = yield* service.checkBudget({
        botId: BOT,
        profile: tight,
        nowMs: NOW + 5 * 60_000,
        providerReportsCost: false,
      });
      expect(blocked.allowed).toBe(false);
      expect(blocked.code).toBe("max_concurrency_reached");

      // The run never finished, but 15 minutes later its slot is expired.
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

it.effect("recordRunFinished releases the slot immediately, even within the duration", () =>
  withService((service) =>
    Effect.gen(function* () {
      const tight = profile({ maxConcurrentRuns: 1, maxDurationMinutes: 15 });
      yield* service.recordRunStarted({ botId: BOT, runKey: "run-1", nowMs: NOW });
      yield* service.recordRunFinished({ botId: BOT, runKey: "run-1" });
      const verdict = yield* service.checkBudget({
        botId: BOT,
        profile: tight,
        nowMs: NOW + 60_000,
        providerReportsCost: false,
      });
      expect(verdict.allowed).toBe(true);
    }),
  ),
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
