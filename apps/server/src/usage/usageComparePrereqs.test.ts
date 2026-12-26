// oxlint-disable effecttsgo/node-builtin-import -- Integration prereq tests inspect temporary cache and SQLite database trees on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsContract } from "@t3tools/contracts/settings";
import { UsageDay, type UsageSummaryInput } from "@t3tools/contracts/usage";
import { makeCursorAccountUsageReader } from "@t3tools/provider-cursor/server/accountUsage";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import {
  applyUsageLimitsWithDenial,
  guardUsageLimitsOnDenied,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { computeComparisonWindows } from "@t3tools/shared/usageCompare";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import {
  ANTIGRAVITY_CACHE_FILE_NAME,
  antigravityRateModel,
} from "../provider/Drivers/antigravityUsageReader.ts";
import * as ProviderHostLive from "../provider/ProviderHostLive.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexUsageHistory from "./CodexUsageHistory.ts";
import {
  CURSOR_CACHE_FILE_NAME,
  OPENCODE_CACHE_FILE_NAME,
  SUMMARY_CACHE_FILE_NAME,
  purgeDiskUsageCachesOnSettingsChange,
} from "./usageCachePurge.ts";
import { SCAN_CACHE_FILE_NAME } from "./usageScanCache.ts";
import * as UsageService from "./UsageService.ts";

function createSeededRng(seed: number) {
  let state = seed >>> 0;
  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    int: (min: number, maxInclusive: number): number =>
      min + (nextUint32() % (maxInclusive - min + 1)),
    bool: (p = 0.5): boolean => nextUint32() / 4_294_967_296 < p,
  };
}

async function writeAntigravityStepDb(dbPath: string, timestampSec = 1785578400) {
  await NodeFSP.mkdir(NodePath.dirname(dbPath), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
    // Encodes tag 9 (input=100, output=7) plus tag 8 timestamp nested field.
    const varint = (value: number): number[] => {
      const out: number[] = [];
      let v = value;
      while (v >= 0x80) {
        out.push((v & 0x7f) | 0x80);
        v >>>= 7;
      }
      out.push(v);
      return out;
    };
    const tsBytes = [0x08, ...varint(timestampSec)];
    const metadata = new Uint8Array([
      0x4a,
      4,
      0x10,
      100,
      0x18,
      7,
      0x42,
      tsBytes.length,
      ...tsBytes,
    ]);
    db.prepare("INSERT INTO steps VALUES (?, ?)").run(0, metadata);
  } finally {
    db.close();
  }
}

async function writeEmptySchemaDb(dbPath: string, withStepsTable = false) {
  await NodeFSP.mkdir(NodePath.dirname(dbPath), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    if (withStepsTable) {
      db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
      db.prepare("INSERT INTO steps VALUES (?, ?)").run(0, new Uint8Array([0x08, 0x01]));
    } else {
      db.exec("CREATE TABLE future_format_v99 (id INTEGER PRIMARY KEY, blob BLOB)");
      db.prepare("INSERT INTO future_format_v99 VALUES (1, ?)").run(new Uint8Array([1, 2, 3]));
    }
  } finally {
    db.close();
  }
}

function makeUsageServiceLayer(input: {
  readonly home: string;
  readonly stateDir: string;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly antigravityDataDir?: string;
}) {
  const baseDeps = Layer.mergeAll(
    NodeServices.layer,
    NodeNodeCrypto.layer,
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Hostname, "prereqs-test-host"),
    Layer.succeed(HostProcess.HomeDirectory, input.home),
    Layer.succeed(HostProcess.Environment, {
      HOME: input.home,
      GROK_HOME: NodePath.join(input.home, "grok"),
      PI_CODING_AGENT_DIR: NodePath.join(input.home, "pi"),
      OPENCODE_DATA_DIR: NodePath.join(input.home, "opencode"),
      ANTIGRAVITY_DATA_DIR:
        input.antigravityDataDir ?? NodePath.join(input.home, "antigravity-unused"),
      XDG_CONFIG_HOME: NodePath.join(input.home, "config"),
      APPDATA: NodePath.join(input.home, "config"),
    }),
    ServerSettings.layerTest(input.settings),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}))),
      ),
    ),
  );
  const configLayer = ServerConfig.layerTest(process.cwd(), input.stateDir).pipe(
    Layer.provideMerge(baseDeps),
  );
  const hostLayer = Layer.mergeAll(
    ProviderHostLive.layer.pipe(
      Layer.provideMerge(
        BackgroundPolicy.layer.pipe(
          Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
        ),
      ),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(configLayer),
    ),
    CodexUsageHistory.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
  );

  const cursorLayer = Layer.fresh(CursorUsageAccounts.layer).pipe(
    Layer.provide(CursorAccountReader.layer),
    Layer.provideMerge(hostLayer),
  );

  return Layer.mergeAll(
    cursorLayer,
    AntigravityUsage.layer.pipe(Layer.provideMerge(hostLayer)),
    Layer.succeed(MuseUsageHome.MuseUsageHome, { resolve: () => Effect.succeedSome(undefined) }),
  );
}

describe("Usage comparison prerequisite fixes (#46198, #48929, DST 26h cap, revocation purge)", () => {
  it.effect(
    "deduplicates overlapping Cursor personal + team usage events to 1x across 40 generative trials (#46198)",
    () =>
      Effect.gen(function* () {
        const rng = createSeededRng(0x46198);
        const accessToken = `header.${Buffer.from(JSON.stringify({ sub: "auth|gen" })).toString("base64url")}.sig`;

        interface RawEvent {
          readonly timestamp: string;
          readonly model: string;
          readonly conversationId: string;
          readonly chargedCents: number;
          readonly tokenUsage: {
            readonly inputTokens: number;
            readonly outputTokens: number;
            readonly cacheReadTokens: number;
            readonly cacheWriteTokens: number;
            readonly totalCents: number;
          };
        }

        const makeEvent = (id: number, tsOffset: number, outTok: number): RawEvent => ({
          timestamp: String(1780000000000 + tsOffset * 1000),
          model: id % 2 === 0 ? "claude-sonnet-4-5" : "gpt-5.4",
          conversationId: `conv-${id}`,
          chargedCents: 0,
          tokenUsage: {
            inputTokens: 10,
            outputTokens: outTok,
            cacheReadTokens: 20,
            cacheWriteTokens: 5,
            totalCents: outTok,
          },
        });

        for (let trial = 0; trial < 40; trial += 1) {
          const teamCount = rng.int(1, 4);
          const teamIds = Array.from({ length: teamCount }, (_, i) => 100 + i);
          const personalEvents: RawEvent[] = [];
          const teamEvents = new Map<number, RawEvent[]>(teamIds.map((id) => [id, []]));

          let expectedCount = 0;
          let expectedOutputTokens = 0;
          let expectedCostCents = 0;

          const sharedCount = rng.int(1, 6);
          for (let s = 0; s < sharedCount; s += 1) {
            const event = makeEvent(s, s * 10 + trial, 10 + s);
            const multiplicity = rng.bool(0.3) ? 2 : 1; // legitimate repeat within same scope
            for (let m = 0; m < multiplicity; m += 1) {
              personalEvents.push(event);
              // Overlapping copy appears in 1..teamCount teams.
              for (const teamId of teamIds) {
                if (teamId === teamIds[0] || rng.bool(0.6)) {
                  teamEvents.get(teamId)!.push(event);
                }
              }
            }
            expectedCount += multiplicity;
            expectedOutputTokens += multiplicity * event.tokenUsage.outputTokens;
            expectedCostCents += multiplicity * event.tokenUsage.totalCents;
          }

          const personalOnlyCount = rng.int(0, 3);
          for (let p = 0; p < personalOnlyCount; p += 1) {
            const event = makeEvent(100 + p, 1000 + p, 30 + p);
            personalEvents.push(event);
            expectedCount += 1;
            expectedOutputTokens += event.tokenUsage.outputTokens;
            expectedCostCents += event.tokenUsage.totalCents;
          }

          for (const teamId of teamIds) {
            if (rng.bool(0.6)) {
              const event = makeEvent(teamId * 10, 5000 + teamId, 50 + (teamId % 10));
              teamEvents.get(teamId)!.push(event);
              expectedCount += 1;
              expectedOutputTokens += event.tokenUsage.outputTokens;
              expectedCostCents += event.tokenUsage.totalCents;
            }
          }

          const httpClient = HttpClient.make((request, url, _signal, fiber) =>
            Effect.sync(() => {
              const init = Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit);
              const bodyText =
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "";
              if (url.pathname === "/auth/exchange_user_api_key") {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ accessToken: accessToken }),
                );
              }
              if (url.pathname.endsWith("/GetMe")) {
                return HttpClientResponse.fromWeb(request, Response.json({ userId: 7 }));
              }
              if (url.pathname.endsWith("/GetTeams")) {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ teams: teamIds.map((id) => ({ id })) }),
                );
              }
              const parsed = JSON.parse(bodyText) as { teamId?: number };
              const rows =
                parsed.teamId === undefined
                  ? personalEvents
                  : (teamEvents.get(parsed.teamId) ?? []);
              void init;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  totalUsageEventsCount: rows.length,
                  usageEventsDisplay: rows,
                }),
              );
            }),
          );

          const result = yield* makeCursorAccountUsageReader.pipe(
            Effect.flatMap((read) =>
              read({ kind: "apiKey", apiKey: accessToken }, 0, 1790000000000),
            ),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          );

          assert.isNull(result.error);
          assert.strictEqual(result.records.length, expectedCount, `trial=${trial}`);
          const actualOut = result.records.reduce((sum, r) => sum + r.totals.outputTokens, 0);
          const actualCents = result.records.reduce(
            (sum, r) => sum + Math.round((r.reportedCostUsd ?? 0) * 100),
            0,
          );
          assert.strictEqual(actualOut, expectedOutputTokens, `trial=${trial} outputTokens`);
          assert.strictEqual(actualCents, expectedCostCents, `trial=${trial} costCents`);
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeNodeCrypto.layer))),
  );

  it.effect(
    "normalizes -xhigh rates, excludes unconfigured Antigravity dirs, and emits explicit warning when .db yields 0 records (#48929)",
    () =>
      Effect.gen(function* () {
        // 1) -xhigh normalization alongside existing effort suffixes.
        assert.strictEqual(antigravityRateModel("gpt-oss-120b-xhigh"), "gpt-oss-120b");
        assert.strictEqual(antigravityRateModel("claude-opus-4-6-xhigh"), "claude-opus-4-6");
        assert.strictEqual(antigravityRateModel("gemini-3.8-flash-xhigh"), "gemini-3.8-flash");
        assert.strictEqual(antigravityRateModel("gemini-3-flash-agent"), "gemini-3.5-flash");

        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "agy-prereqs-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true })),
        );

        const baseDir = NodePath.join(tempDir, "server");
        const stateDir = NodePath.join(baseDir, "userdata");
        const allowedDataDir = NodePath.join(tempDir, "agy-data-allowed");
        const allowedId = ProviderInstanceId.make("agy-allowed");
        const deniedId = ProviderInstanceId.make("agy-denied");
        const hashId = (id: string) => NodeCrypto.createHash("sha256").update(id).digest("hex");

        const allowedProfileDb = NodePath.join(
          stateDir,
          "providers",
          "antigravity",
          hashId(allowedId),
          "antigravity-acp",
          "conversations",
          "allowed.db",
        );
        const deniedProfileDb = NodePath.join(
          stateDir,
          "providers",
          "antigravity",
          hashId(deniedId),
          "antigravity-acp",
          "conversations",
          "denied.db",
        );
        const unconfiguredProfileDb = NodePath.join(
          stateDir,
          "providers",
          "antigravity",
          hashId("ghost-unconfigured"),
          "antigravity-acp",
          "conversations",
          "ghost.db",
        );

        const stepTs = Math.floor(Date.parse("2026-08-01T10:00:00.000Z") / 1000);
        yield* Effect.promise(async () => {
          await writeAntigravityStepDb(allowedProfileDb, stepTs);
          await writeAntigravityStepDb(deniedProfileDb, stepTs);
          await writeAntigravityStepDb(unconfiguredProfileDb, stepTs);
          // Empty/unknown-schema DB inside allowedDataDir -> must produce explicit 0-record partial diagnostic.
          await writeEmptySchemaDb(
            NodePath.join(allowedDataDir, "conversations", "unknown_v99.db"),
            false,
          );
        });

        const window: UsageSummaryInput = {
          timeZone: "UTC",
          sinceDay: UsageDay.make("2026-07-31"),
          untilDay: UsageDay.make("2026-08-02"),
        };

        const layer = makeUsageServiceLayer({
          home: tempDir,
          stateDir: baseDir,
          antigravityDataDir: allowedDataDir,
          settings: {
            providerInstances: {
              [allowedId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                usageAccess: "allowed",
                config: {},
              },
              [deniedId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                usageAccess: "denied",
                config: {},
              },
            },
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const summary = yield* service.readSummary({ ...window, awaitRefresh: true });
          const agySources = summary.sources.filter(
            (s) => s.fingerprint.provider === "antigravity",
          );

          // Only allowed profile DB contributes records (7 output tokens, not 21 from denied/unconfigured).
          const totalOut = summary.buckets.reduce((sum, b) => sum + b.totals.outputTokens, 0);
          assert.strictEqual(totalOut, 7);

          // Unconfigured & denied profile dirs must never appear in scanned sources.
          assert.isFalse(
            agySources.some(
              (s) =>
                s.fingerprint.resolvedHomePath.includes(hashId("ghost-unconfigured")) ||
                s.fingerprint.resolvedHomePath.includes(hashId(deniedId)),
            ),
          );

          // Directory with .db yielding 0 records must NOT report silent "ok".
          const zeroRecordSource = agySources.find((s) =>
            s.fingerprint.resolvedHomePath.includes("agy-data-allowed"),
          );
          assert.ok(zeroRecordSource);
          assert.strictEqual(zeroRecordSource.status, "partial");
          assert.include(zeroRecordSource.message ?? "", "0 usage records");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "accepts 25h/26h hourly windows on DST fall-back day and >=1000ms sub-minute Today queries while rejecting >26h",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "dst-hourly-cap-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true })),
        );

        const claudeDir = NodePath.join(tempDir, "claude", "projects", "p1");
        yield* Effect.promise(() => NodeFSP.mkdir(claudeDir, { recursive: true }));

        const lines = [
          // 00:00:10 EST on 2026-11-02 (inside sub-minute 20s window)
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-11-02T05:00:10.000Z",
            requestId: "req_sub1",
            sessionId: "s-sub",
            message: {
              id: "msg_sub1",
              model: "claude-sonnet-4-5",
              usage: { input_tokens: 10, output_tokens: 13 },
            },
          }),
          // 00:00:25 EST on 2026-11-02 (outside 20s window)
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-11-02T05:00:25.000Z",
            requestId: "req_sub2",
            sessionId: "s-sub",
            message: {
              id: "msg_sub2",
              model: "claude-sonnet-4-5",
              usage: { input_tokens: 10, output_tokens: 99 },
            },
          }),
          // 01:30 EDT on 2026-11-01 (25h DST fall-back day)
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-11-01T05:30:00.000Z",
            requestId: "req_dst1",
            sessionId: "s-dst",
            message: {
              id: "msg_dst1",
              model: "claude-sonnet-4-5",
              usage: { input_tokens: 10, output_tokens: 21 },
            },
          }),
          // 23:30 EST on 2026-11-01 (25th hour of 25h DST fall-back day)
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-11-02T04:30:00.000Z",
            requestId: "req_dst2",
            sessionId: "s-dst",
            message: {
              id: "msg_dst2",
              model: "claude-sonnet-4-5",
              usage: { input_tokens: 10, output_tokens: 34 },
            },
          }),
        ].join("\n");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(claudeDir, "sess.jsonl"), lines),
        );

        yield* TestClock.setTime(Date.parse("2026-11-02T05:05:00.000Z"));
        const layer = makeUsageServiceLayer({
          home: tempDir,
          stateDir: NodePath.join(tempDir, "state"),
          settings: {
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                usageAccess: "allowed",
                config: { homePath: NodePath.join(tempDir, "claude") },
              },
            },
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;

          // 1) 25h DST fall-back day in America/New_York succeeds.
          const fallBack25h = yield* service.readSummary({
            sinceDay: UsageDay.make("2026-11-01"),
            untilDay: UsageDay.make("2026-11-01"),
            timeZone: "America/New_York",
            resolution: "hour",
            sinceTime: "2026-11-01T04:00:00.000Z",
            untilTime: "2026-11-02T05:00:00.000Z",
            awaitRefresh: true,
          });
          assert.strictEqual(
            fallBack25h.buckets.reduce((s, b) => s + b.totals.outputTokens, 0),
            21 + 34,
          );

          // 2) Exact 26h cap succeeds, while 26h + 1ms rejects with invalidWindow.
          const exact26h = yield* service.readSummary({
            sinceDay: UsageDay.make("2026-11-01"),
            untilDay: UsageDay.make("2026-11-02"),
            timeZone: "America/New_York",
            resolution: "hour",
            sinceTime: "2026-11-01T04:00:00.000Z",
            untilTime: "2026-11-02T06:00:00.000Z",
          });
          assert.ok(exact26h);

          const over26h = yield* Effect.exit(
            service.readSummary({
              sinceDay: UsageDay.make("2026-11-01"),
              untilDay: UsageDay.make("2026-11-02"),
              timeZone: "America/New_York",
              resolution: "hour",
              sinceTime: "2026-11-01T04:00:00.000Z",
              untilTime: "2026-11-02T06:00:00.001Z",
            }),
          );
          assert.isTrue(Exit.isFailure(over26h));

          // 3) Sub-minute Today query (20s >= 1_000ms) from computeComparisonWindows succeeds.
          const subMinuteCmp = computeComparisonWindows(
            { preset: "today" },
            Date.parse("2026-11-02T05:00:20.000Z"),
            "America/New_York",
          );
          assert.strictEqual(subMinuteCmp.tooEarly, false);
          const subMinuteSummary = yield* service.readSummary({
            ...subMinuteCmp.current.input,
            awaitRefresh: true,
          });
          assert.strictEqual(
            subMinuteSummary.buckets.reduce((s, b) => s + b.totals.outputTokens, 0),
            13,
          );

          // 4) Clamped spring-forward day-after window (2026-03-09 -> baseline 2026-03-08 23h) passes validation.
          const dayAfterSpring = computeComparisonWindows(
            { preset: "today" },
            Date.parse("2026-03-10T03:30:00.000Z"),
            "America/New_York",
          );
          const springBaseline = yield* service.readSummary(dayAfterSpring.baseline.input);
          assert.strictEqual(springBaseline.sinceDay, "2026-03-08");
          assert.strictEqual(springBaseline.untilDay, "2026-03-08");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "purges scan, summary, provider disk caches, and gates limit probes immediately on usageAccess: denied",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "revocation-purge-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true })),
        );

        const stateDir = NodePath.join(tempDir, "state");
        yield* Effect.promise(() => NodeFSP.mkdir(stateDir, { recursive: true }));

        const agyId = ProviderInstanceId.make("agy-1");
        const cursorId = ProviderInstanceId.make("cursor-1");
        const opencodeId = ProviderInstanceId.make("opencode-1");
        const claudeId = ProviderInstanceId.make("claude-keep");

        // Seed all usage disk cache files before revocation.
        const agyHash = NodeCrypto.createHash("sha256").update(agyId).digest("hex");
        const agyDbPath = NodePath.join(
          stateDir,
          "providers",
          "antigravity",
          agyHash,
          "antigravity-acp",
          "conversations",
          "conv.db",
        );
        const claudeFile = NodePath.join(tempDir, "claude", "projects", "p", "keep.jsonl");

        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(
            NodePath.join(stateDir, SCAN_CACHE_FILE_NAME),
            JSON.stringify({
              version: 18,
              files: {
                [claudeFile]: {
                  p: "claude",
                  s: 10,
                  m: 1,
                  r: [],
                  t: [],
                  mr: 0,
                  o: 0,
                  gl: 0,
                  gh: 0,
                  cs: {},
                },
                "/cursor/home/log.json": {
                  p: "cursor",
                  s: 10,
                  m: 1,
                  r: [],
                  t: [],
                  mr: 0,
                  o: 0,
                  gl: 0,
                  gh: 0,
                  cs: {},
                },
              },
              sources: {
                [`claude\0${claudeFile}`]: { status: "ok" },
                "cursor\0/cursor/home": { status: "ok" },
              },
              coveredSince: {
                [`claude\0${claudeFile}`]: 1,
                "cursor\0/cursor/home": 1,
              },
            }),
          );
          await NodeFSP.writeFile(
            NodePath.join(stateDir, SUMMARY_CACHE_FILE_NAME),
            JSON.stringify({
              version: 1,
              entries: [
                {
                  key: JSON.stringify([claudeId]),
                  summary: {
                    buckets: [{ provider: "claude" }],
                    sources: [{ status: "ok", fingerprint: { provider: "claude" } }],
                  },
                },
                {
                  key: JSON.stringify([cursorId]),
                  summary: {
                    buckets: [{ provider: "cursor" }],
                    sources: [{ status: "ok", fingerprint: { provider: "cursor" } }],
                  },
                },
              ],
            }),
          );
          await NodeFSP.writeFile(
            NodePath.join(stateDir, ANTIGRAVITY_CACHE_FILE_NAME),
            JSON.stringify({
              version: 1,
              databases: {
                [agyDbPath]: { fingerprint: "1:1", data: null },
              },
            }),
          );
          await NodeFSP.writeFile(
            NodePath.join(stateDir, CURSOR_CACHE_FILE_NAME),
            JSON.stringify({ version: 2, entries: { demo: [] } }),
          );
          await NodeFSP.writeFile(
            NodePath.join(stateDir, OPENCODE_CACHE_FILE_NAME),
            JSON.stringify({ version: 1, entries: {} }),
          );
        });

        const claudeConfig = {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          usageAccess: "allowed" as const,
          config: {},
        };
        const agyConfig = {
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          usageAccess: "allowed" as const,
          config: {},
        };
        const cursorConfig = {
          driver: ProviderDriverKind.make("cursor"),
          enabled: true,
          usageAccess: "allowed" as const,
          config: {},
        };
        const opencodeConfig = {
          driver: ProviderDriverKind.make("opencode"),
          enabled: true,
          usageAccess: "allowed" as const,
          config: {},
        };

        const previous = {
          providerInstances: {
            [claudeId]: claudeConfig,
            [agyId]: agyConfig,
            [cursorId]: cursorConfig,
            [opencodeId]: opencodeConfig,
          } as ServerSettingsContract["providerInstances"],
          usageLimitSources: {} as ServerSettingsContract["usageLimitSources"],
        };

        const next = {
          providerInstances: {
            [claudeId]: claudeConfig,
            [agyId]: { ...agyConfig, usageAccess: "denied" as const },
            [cursorId]: { ...cursorConfig, usageAccess: "denied" as const },
            [opencodeId]: { ...opencodeConfig, usageAccess: "denied" as const },
          } as ServerSettingsContract["providerInstances"],
          usageLimitSources: {} as ServerSettingsContract["usageLimitSources"],
        };

        yield* purgeDiskUsageCachesOnSettingsChange({ stateDir, previous, next }).pipe(
          Effect.provide(NodeServices.layer),
        );

        // Scan cache removes revoked cursor entries while keeping allowed claude entry.
        const scanDoc = JSON.parse(
          yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(stateDir, SCAN_CACHE_FILE_NAME), "utf8"),
          ),
        ) as {
          files: Record<string, unknown>;
          sources: Record<string, unknown>;
          coveredSince: Record<string, unknown>;
        };
        assert.isTrue(claudeFile in scanDoc.files);
        assert.isFalse("/cursor/home/log.json" in scanDoc.files);
        assert.isFalse("cursor\0/cursor/home" in scanDoc.sources);
        assert.isFalse("cursor\0/cursor/home" in scanDoc.coveredSince);

        // Summary cache keeps claude-only entry and drops cursor entry.
        const summaryDoc = JSON.parse(
          yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(stateDir, SUMMARY_CACHE_FILE_NAME), "utf8"),
          ),
        ) as { entries: Array<{ key: string }> };
        assert.strictEqual(summaryDoc.entries.length, 1);
        assert.include(summaryDoc.entries[0]!.key, claudeId);

        // Provider-specific disk caches are deleted when no allowed instance remains.
        const exists = (fileName: string) =>
          Effect.promise(() =>
            NodeFSP.access(NodePath.join(stateDir, fileName))
              .then(() => true)
              .catch(() => false),
          );
        assert.isFalse(yield* exists(ANTIGRAVITY_CACHE_FILE_NAME));
        assert.isFalse(yield* exists(CURSOR_CACHE_FILE_NAME));
        assert.isFalse(yield* exists(OPENCODE_CACHE_FILE_NAME));

        // Limit probes and stream updates are gated on usageAccess === "denied" without breaking undefined access.
        let probeCalls = 0;
        const probeEffect = Effect.sync(() => {
          probeCalls += 1;
          return makeUsageLimits({
            checkedAt: "2026-08-10T10:00:00.000Z",
            windows: [{ id: "w", kind: "session", label: "Session", usedPercent: 55 }],
          });
        });

        const deniedLimits = yield* guardUsageLimitsOnDenied(Effect.succeed(true), probeEffect);
        assert.strictEqual(probeCalls, 0);
        assert.strictEqual(deniedLimits.needsUsageAccess, true);
        assert.deepStrictEqual(deniedLimits.windows, []);

        const undefinedAccessLimits = yield* guardUsageLimitsOnDenied(
          Effect.succeed(false),
          probeEffect,
        );
        assert.strictEqual(probeCalls, 1);
        assert.strictEqual(undefinedAccessLimits.windows[0]?.usedPercent, 55);

        const applied: Array<{ needsUsageAccess?: boolean; windows: readonly unknown[] }> = [];
        yield* applyUsageLimitsWithDenial(
          Effect.succeed(true),
          (report) =>
            Effect.sync(() => {
              applied.push({
                ...(report.needsUsageAccess ? { needsUsageAccess: true } : {}),
                windows: report.windows,
              });
            }),
          {
            checkedAt: "2026-08-10T10:00:00.000Z",
            windows: [{ id: "w", kind: "session", label: "Session", usedPercent: 80 }],
            complete: true,
          },
        );
        assert.deepStrictEqual(applied, [{ needsUsageAccess: true, windows: [] }]);
      }),
  );
});
