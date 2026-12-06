import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { BotId, BotUsageRecordItem } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import {
  BotUsageLogService,
  layer as botUsageLogLayer,
  layerConfig,
  scrubUsagePayload,
  serializeUsagePayload,
} from "./BotUsageLogService.ts";

const botA = "bot-a" as BotId;
const botB = "bot-b" as BotId;

const testLayer = (jsonlPath?: string) =>
  botUsageLogLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layerSecureRandom,
        NodeSqliteClient.layer({ filename: ":memory:" }),
        jsonlPath === undefined ? Layer.empty : layerConfig({ jsonlPath }),
      ),
    ),
  );

const event = (overrides: Partial<BotUsageRecordItem> = {}): BotUsageRecordItem => ({
  surface: "server",
  category: "bot",
  eventType: "bot.created",
  ...overrides,
});

describe("scrubUsagePayload", () => {
  it("redacts credential-shaped keys recursively and truncates long strings", () => {
    const longText = "x".repeat(600);
    const scrubbed = scrubUsagePayload({
      token: "abc",
      apiKey: "abc",
      webhookKey: "abc",
      Authorization: "abc",
      cookieValue: "abc",
      nested: {
        password: "abc",
        pkceVerifier: "abc",
        safe: "keep-me",
        deep: { clientSecret: "abc", note: longText },
      },
      list: [{ refreshToken: "abc", ok: 1 }],
      count: 3,
      flag: true,
    });
    assert.strictEqual(scrubbed.token, "[redacted]");
    assert.strictEqual(scrubbed.apiKey, "[redacted]");
    assert.strictEqual(scrubbed.webhookKey, "[redacted]");
    assert.strictEqual(scrubbed.Authorization, "[redacted]");
    assert.strictEqual(scrubbed.cookieValue, "[redacted]");
    const nested = scrubbed.nested as Record<string, unknown>;
    assert.strictEqual(nested.password, "[redacted]");
    assert.strictEqual(nested.pkceVerifier, "[redacted]");
    assert.strictEqual(nested.safe, "keep-me");
    const deep = nested.deep as Record<string, unknown>;
    assert.strictEqual(deep.clientSecret, "[redacted]");
    assert.strictEqual((deep.note as string).length, 513);
    assert.strictEqual((deep.note as string).endsWith("…"), true);
    const list = scrubbed.list as Array<Record<string, unknown>>;
    assert.strictEqual(list[0]?.refreshToken, "[redacted]");
    assert.strictEqual(list[0]?.ok, 1);
    assert.strictEqual(scrubbed.count, 3);
    assert.strictEqual(scrubbed.flag, true);
  });

  it("caps serialized payloads at 4 KiB and stays valid JSON", () => {
    const payload: Record<string, unknown> = {};
    for (let index = 0; index < 40; index++) {
      payload[`field_${index}`] = "y".repeat(400);
    }
    const serialized = serializeUsagePayload(payload);
    assert.strictEqual(new TextEncoder().encode(serialized).length <= 4096, true);
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    assert.strictEqual(typeof parsed, "object");
    assert.strictEqual(JSON.parse(serializeUsagePayload({ hello: "world" })).hello, "world");
  });
});

describe("BotUsageLogService", () => {
  it.effect("records batches into SQLite and mirrors compact NDJSON with 0600 permissions", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const rootDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-usage-log-test-" });
      const jsonlPath = `${rootDir}/bot-usage-events.jsonl`;
      yield* Effect.gen(function* () {
        const usageLog = yield* BotUsageLogService;
        const result = yield* usageLog.recordBatch({
          events: [
            event({ botId: botA, durationMs: 12, outcome: "ok", payload: { model: "haiku" } }),
            event({
              botId: botA,
              category: "turn",
              eventType: "turn.completed",
              payload: { userChars: 10, assistantChars: 42, token: "never-stored" },
            }),
          ],
        });
        assert.strictEqual(result.recorded, 2);
        assert.strictEqual(usageLog.jsonlPath, jsonlPath);

        const listed = yield* usageLog.listEvents({ botId: botA });
        assert.strictEqual(listed.events.length, 2);
        const turnEvent = listed.events.find((entry) => entry.eventType === "turn.completed");
        assert.strictEqual(turnEvent?.payloadJson.includes("never-stored"), false);
        assert.strictEqual(turnEvent?.payloadJson.includes("[redacted]"), true);
      }).pipe(Effect.provide(testLayer(jsonlPath)));

      const stat = yield* fileSystem.stat(jsonlPath);
      assert.strictEqual(stat.mode & 0o777, 0o600);
      const raw = yield* fileSystem.readFileString(jsonlPath);
      const lines = raw.trim().split("\n");
      assert.strictEqual(lines.length, 2);
      const first = JSON.parse(lines[0]!) as Record<string, unknown>;
      assert.strictEqual(first.eventType, "bot.created");
      assert.strictEqual(first.botId, botA);
      assert.strictEqual((first.payload as Record<string, unknown>).model, "haiku");
      const second = JSON.parse(lines[1]!) as Record<string, unknown>;
      assert.strictEqual((second.payload as Record<string, unknown>).token, "[redacted]");
      assert.strictEqual(raw.includes("\n\n"), false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("works without a JSONL config and recordBestEffort never fails", () =>
    Effect.gen(function* () {
      const usageLog = yield* BotUsageLogService;
      assert.strictEqual(usageLog.jsonlPath, null);
      yield* usageLog.recordBestEffort(event({ botId: botA }));
      const listed = yield* usageLog.listEvents({});
      assert.strictEqual(listed.events.length, 1);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("filters listEvents by bot, category, eventType, surface, and sinceIso", () =>
    Effect.gen(function* () {
      const usageLog = yield* BotUsageLogService;
      // The vitest clock starts at the epoch, so recent events carry explicit timestamps.
      const recent = "2026-06-01T00:00:00.000Z";
      yield* usageLog.recordBatch({
        events: [
          event({
            botId: botA,
            category: "bot",
            eventType: "bot.created",
            surface: "server",
            occurredAt: recent,
          }),
          event({
            botId: botA,
            category: "cockpit",
            eventType: "cockpit.read",
            surface: "server",
            occurredAt: "2020-01-01T00:00:00.000Z",
          }),
          event({
            botId: botB,
            category: "ui",
            eventType: "ui.cockpit_toggled",
            surface: "web",
            occurredAt: recent,
          }),
        ],
      });

      assert.strictEqual((yield* usageLog.listEvents({ botId: botA })).events.length, 2);
      assert.strictEqual((yield* usageLog.listEvents({ category: "ui" })).events.length, 1);
      assert.strictEqual(
        (yield* usageLog.listEvents({ eventType: "bot.created" })).events.length,
        1,
      );
      assert.strictEqual((yield* usageLog.listEvents({ surface: "web" })).events.length, 1);
      assert.strictEqual(
        (yield* usageLog.listEvents({ sinceIso: "2024-01-01T00:00:00.000Z" })).events.length,
        2,
      );
      assert.strictEqual(
        (yield* usageLog.listEvents({ botId: botA, category: "cockpit" })).events.length,
        1,
      );
      const limited = yield* usageLog.listEvents({ limit: 1 });
      assert.strictEqual(limited.events.length, 1);
      // Newest first: the 2020 cockpit.read event is oldest, never first.
      assert.strictEqual(limited.events[0]?.eventType === "cockpit.read", false);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("summarizes counts by dimension and averages durations", () =>
    Effect.gen(function* () {
      const usageLog = yield* BotUsageLogService;
      const jsonlless = usageLog.jsonlPath;
      yield* usageLog.recordBatch({
        events: [
          event({ botId: botA, surface: "server", outcome: "ok", durationMs: 10 }),
          event({
            botId: botA,
            surface: "web",
            category: "ui",
            eventType: "ui.cockpit_toggled",
            outcome: "ok",
            durationMs: 30,
          }),
          event({
            botId: botB,
            surface: "web",
            category: "ui",
            eventType: "ui.cockpit_toggled",
            outcome: "error",
          }),
          event({ category: "mcp", eventType: "mcp.tool_called", outcome: "approval_required" }),
        ],
      });
      const summary = yield* usageLog.summarize({});
      assert.strictEqual(summary.totalEvents, 4);
      assert.strictEqual(summary.jsonlPath, jsonlless);
      const countOf = (entries: ReadonlyArray<{ key: string; count: number }>, key: string) =>
        entries.find((entry) => entry.key === key)?.count ?? 0;
      assert.strictEqual(countOf(summary.bySurface, "web"), 2);
      // The mcp event inherits the helper's server surface default.
      assert.strictEqual(countOf(summary.bySurface, "server"), 2);
      assert.strictEqual(countOf(summary.byCategory, "ui"), 2);
      assert.strictEqual(countOf(summary.byEventType, "ui.cockpit_toggled"), 2);
      assert.strictEqual(countOf(summary.byBot, botA), 2);
      assert.strictEqual(countOf(summary.byBot, botB), 1);
      assert.strictEqual(countOf(summary.byBot, "(none)"), 1);
      assert.strictEqual(countOf(summary.byOutcome, "ok"), 2);
      assert.strictEqual(countOf(summary.byOutcome, "error"), 1);
      assert.strictEqual(countOf(summary.byOutcome, "approval_required"), 1);
      assert.strictEqual(summary.avgDurationMs, 20);

      const filtered = yield* usageLog.summarize({ botId: botB });
      assert.strictEqual(filtered.totalEvents, 1);
      assert.strictEqual(filtered.avgDurationMs, null);

      const sinceFiltered = yield* usageLog.summarize({ sinceIso: "2999-01-01T00:00:00.000Z" });
      assert.strictEqual(sinceFiltered.totalEvents, 0);
      assert.strictEqual(sinceFiltered.sinceIso, "2999-01-01T00:00:00.000Z");
      assert.strictEqual(sinceFiltered.avgDurationMs, null);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("prunes events past the age window and beyond the row cap", () =>
    Effect.gen(function* () {
      const usageLog = yield* BotUsageLogService;
      // Move the test clock to the modern era before recording so the staleness window is real.
      yield* TestClock.adjust("20000 days");
      const stale = "2000-01-01T00:00:00.000Z";
      yield* usageLog.recordBatch({
        events: [
          event({ botId: botA, occurredAt: stale, eventType: "bot.created" }),
          event({ botId: botA, occurredAt: stale, eventType: "bot.updated" }),
          event({ botId: botA, eventType: "bot.marked_read" }),
          event({ botId: botA, eventType: "cockpit.read", category: "cockpit" }),
          event({ botId: botB, eventType: "bot.created" }),
        ],
      });
      assert.strictEqual((yield* usageLog.listEvents({})).events.length, 5);

      const prunedByAge = yield* usageLog.pruneOldEvents({ maxAgeDays: 90 });
      assert.strictEqual(prunedByAge.pruned, 2);
      assert.strictEqual((yield* usageLog.listEvents({})).events.length, 3);

      const prunedByCap = yield* usageLog.pruneOldEvents({ maxRows: 1 });
      assert.strictEqual(prunedByCap.pruned, 2);
      const remaining = yield* usageLog.listEvents({});
      assert.strictEqual(remaining.events.length, 1);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("keeps payloads metadata-only when recording through the service", () =>
    Effect.gen(function* () {
      const usageLog = yield* BotUsageLogService;
      yield* usageLog.recordEvent(
        event({
          botId: botA,
          payload: {
            authorization: "Bearer secret",
            nested: { cookie: "session=abc" },
            note: "safe",
          },
        }),
      );
      const listed = yield* usageLog.listEvents({ botId: botA });
      const payloadJson = listed.events[0]?.payloadJson ?? "";
      assert.strictEqual(payloadJson.includes("secret"), false);
      assert.strictEqual(payloadJson.includes("session=abc"), false);
      assert.strictEqual(payloadJson.includes("[redacted]"), true);
      assert.strictEqual(payloadJson.includes("safe"), true);
      assert.strictEqual(usageLog.jsonlPath, null);
    }).pipe(Effect.provide(testLayer())),
  );
});
