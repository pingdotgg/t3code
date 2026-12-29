// oxlint-disable effecttsgo/node-builtin-import -- Integration tests seed real transcript and sqlite trees on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsContract } from "@t3tools/contracts/settings";
import { UsageReadError } from "@t3tools/contracts/usage";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { compareQuotaTokenEfficiency } from "@t3tools/shared/usageQuotaEfficiency";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as CodexUsageHistory from "./CodexUsageHistory.ts";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ProviderHostLive from "../provider/ProviderHostLive.ts";
import * as UsageService from "./UsageService.ts";
import * as UsageQuotaHistoryService from "./UsageQuotaHistoryService.ts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import {
  readThreadSpend,
  readUsageQuotaHistoryWithEfficiency,
} from "./quotaEfficiencyAttribution.ts";
import { estimateThreadSpend, type SpendMeter } from "./threadSpend.ts";

function writeCodexLine(input: {
  readonly timestamp: string;
  readonly model: string;
  readonly turnId: string;
  readonly totalTokens: number;
  readonly sessionId?: string;
}): string {
  const inputTokens = Math.floor(input.totalTokens * 0.7);
  const outputTokens = input.totalTokens - inputTokens;
  return (
    JSON.stringify({
      type: "session_meta",
      timestamp: input.timestamp,
      payload: { id: input.sessionId ?? "codex-session" },
    }) +
    "\n" +
    JSON.stringify({
      type: "turn_context",
      timestamp: input.timestamp,
      payload: { model: input.model, turn_id: input.turnId },
    }) +
    "\n" +
    JSON.stringify({
      type: "token_usage_record",
      timestamp: input.timestamp,
      payload: {
        response_id: `resp-${input.turnId}`,
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
        },
      },
    }) +
    "\n"
  );
}

function writeClaudeLine(input: {
  readonly id: string;
  readonly timestamp: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}): string {
  return (
    JSON.stringify({
      type: "assistant",
      timestamp: input.timestamp,
      requestId: `req_${input.id}`,
      sessionId: `session_${input.id}`,
      message: {
        id: `msg_${input.id}`,
        model: input.model,
        usage: { input_tokens: input.inputTokens, output_tokens: input.outputTokens },
      },
    }) + "\n"
  );
}

function makeProvider(input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly checkedAt: string;
  readonly email?: string;
  readonly workspaceId?: string;
  readonly credentialFingerprint?: string;
  readonly endpoint?: string;
  readonly windows: NonNullable<ServerProvider["usageLimits"]>["windows"];
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    displayName: input.instanceId,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      ...(input.email !== undefined ? { email: input.email } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.endpoint !== undefined ? { endpoint: input.endpoint } : {}),
    },
    checkedAt: input.checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: input.checkedAt,
      windows: input.windows,
      ...(input.credentialFingerprint !== undefined
        ? { credentialFingerprint: input.credentialFingerprint }
        : {}),
    },
  };
}

function buildAttributionLayer(input: {
  readonly home: string;
  readonly prefix: string;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
}) {
  const settingsLayer = ServerSettings.layerTest(input.settings);
  const envLayers = Layer.mergeAll(
    Sqlite.layerMemory,
    settingsLayer,
    ServerConfig.layerTest(process.cwd(), NodePath.join(input.home, input.prefix)),
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Hostname, "quota-attr-test"),
    Layer.succeed(HostProcess.HomeDirectory, input.home),
    Layer.succeed(HostProcess.Environment, {
      HOME: input.home,
      GROK_HOME: NodePath.join(input.home, "grok"),
      PI_CODING_AGENT_DIR: NodePath.join(input.home, "pi"),
      OPENCODE_DATA_DIR: NodePath.join(input.home, "opencode"),
      ANTIGRAVITY_DATA_DIR: NodePath.join(input.home, "antigravity"),
      XDG_CONFIG_HOME: NodePath.join(input.home, "config"),
      APPDATA: NodePath.join(input.home, "config"),
    }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}))),
      ),
    ),
  );
  const baseDeps = envLayers.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  const cursorLayer = Layer.fresh(CursorUsageAccounts.layer).pipe(
    Layer.provide(CursorAccountReader.layer),
  );
  const coreDeps = cursorLayer.pipe(
    Layer.provideMerge(AntigravityUsage.layer),
    Layer.provideMerge(
      Layer.succeed(MuseUsageHome.MuseUsageHome, { resolve: () => Effect.succeedSome(undefined) }),
    ),
    Layer.provideMerge(ProviderHostLive.layer),
    Layer.provideMerge(CodexUsageHistory.layer),
    Layer.provideMerge(
      BackgroundPolicy.layer.pipe(
        Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
      ),
    ),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(baseDeps),
  );

  return Layer.provideMerge(UsageQuotaHistoryService.layer, coreDeps);
}

const removeHomeOnExit = (home: string) =>
  Effect.addFinalizer(() =>
    Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
  );

describe("quotaEfficiencyAttribution", () => {
  it("splits measured points across local days, includes bounded delegates and never bridges resets", () => {
    const id = ProviderInstanceId.make("codex");
    const at = (day: number, hour = 0) => Date.UTC(2026, 11, day, hour);
    const iso = (day: number, hour = 0) => DateTime.formatIso(DateTime.makeUnsafe(at(day, hour)));
    const session = { instanceId: id, nativeId: "parent", startedAt: iso(1), completedAt: null };
    const worker = { ...session, nativeId: "child", startedAt: iso(10), completedAt: iso(11, 18) };
    const meter: SpendMeter = {
      provider: "codex",
      instanceIds: [id],
      window: "weekly",
      monthlyUsd: 200,
      partial: false,
      snapshots: [
        { observedAt: iso(1), cycleId: 1, usedPercent: 30 },
        { observedAt: iso(4), cycleId: 1, usedPercent: 40 },
        { observedAt: iso(5), cycleId: 2, usedPercent: 45 },
        { observedAt: iso(9), cycleId: 2, usedPercent: 48 },
        { observedAt: iso(11, 16), cycleId: 2, usedPercent: 48 },
        { observedAt: iso(12), cycleId: 2, usedPercent: 58 },
      ],
    };
    const record = (sessionId: string, day: number, hour: number, costUsd?: number) => ({
      sessionId,
      timestampMs: at(day, hour),
      tokens: 1,
      instanceIds: [id],
      provider: "codex" as const,
      model: "model",
      sourceDir: "home",
      costUsd,
    });
    const records = [
      record("parent", 2, 1),
      record("parent", 4, 5),
      record("parent", 7, 1),
      record("parent", 10, 8, 2),
      record("child", 11, 17, 3),
      record("child", 11, 20, 4),
      record("other", 11, 17, 1),
      record("parent", 12, 1, 2),
    ];
    const result = estimateThreadSpend(
      at(12, 2),
      "Asia/Jakarta",
      [session, worker, worker],
      [meter],
      records,
    );
    assert.deepStrictEqual(
      [result.total, result.today, result.threeDays, result.sevenDays].map(
        (p) => p.shares[0]?.percent,
      ),
      [18, 3, 5, 8],
    );
    assert.isTrue(result.today.partial);
    const unpriced = estimateThreadSpend(
      at(12, 2),
      "UTC",
      [session, worker],
      [meter],
      records
        .slice(0, -1)
        .map((r) => ({ ...r, costUsd: r.sessionId === "other" ? undefined : r.costUsd })),
    );
    assert.strictEqual(unpriced.total.shares[0]?.percent, 18);
    assert.strictEqual(unpriced.threeDays.shares[0]?.percent, 5);
    assert.isTrue(unpriced.total.partial);
    assert.isFalse(unpriced.threeDays.partial);
    assert.isEmpty(unpriced.today.shares);
    assert.isEmpty(estimateThreadSpend(at(12, 2), "UTC", [session], [], records).total.shares);
  });

  it.effect(
    "computes live 5h and 7d window efficiencies plus completed vs incomplete cycle history",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-quota-eff-live-")),
        );
        yield* removeHomeOnExit(home);
        yield* TestClock.setTime(Date.parse("2026-12-10T10:00:00Z"));
        const codexSessions = NodePath.join(home, "codex-main", "sessions", "2026", "12", "10");
        yield* Effect.promise(() => NodeFSP.mkdir(codexSessions, { recursive: true }));

        // Prior 5h cycle window: [2026-12-10T01:00Z, 2026-12-10T06:00Z)
        // Live 5h window:        [2026-12-10T07:00Z, 2026-12-10T10:00Z) (resetsAt 12:00Z, 300m)
        // Live 7d window:        [2026-12-03T12:00Z, 2026-12-10T10:00Z) (resetsAt 12-10T12:00Z, 10080m)
        const contents =
          // Belongs to prior completed cycle + live weekly (3M tokens, incl. unpriced custom model)
          writeCodexLine({
            timestamp: "2026-12-10T03:00:00Z",
            model: "custom-unpriced-codex",
            turnId: "turn-old-cycle",
            totalTokens: 3_000_000,
          }) +
          // Belongs to BOTH live 5h and live weekly (9M tokens + 9M tokens = 18M tokens)
          writeCodexLine({
            timestamp: "2026-12-10T08:00:00Z",
            model: "gpt-5.3-codex",
            turnId: "turn-live-1",
            totalTokens: 9_000_000,
          }) +
          writeCodexLine({
            timestamp: "2026-12-10T09:15:00Z",
            model: "gpt-5.3-codex",
            turnId: "turn-live-2",
            totalTokens: 9_000_000,
          }) +
          // Future / at boundary (>= nowMs): excluded from [start, nowMs)
          writeCodexLine({
            timestamp: "2026-12-10T10:00:00Z",
            model: "gpt-5.3-codex",
            turnId: "turn-boundary",
            totalTokens: 50_000_000,
          });
        yield* Effect.promise(async () => {
          const archive = NodePath.join(home, "codex-main", "archived_sessions");
          await NodeFSP.mkdir(archive, { recursive: true });
          // The archive is complete; a copy of the first event still exists in sessions.
          await NodeFSP.writeFile(NodePath.join(archive, "rollout-1.jsonl"), contents);
          await NodeFSP.writeFile(
            NodePath.join(codexSessions, "rollout-1.jsonl"),
            contents.split("\n").slice(0, 3).join("\n") + "\n",
          );
        });

        const codexId = ProviderInstanceId.make("codex-main");
        const settings: Partial<ServerSettingsContract> = {
          providerInstances: {
            [codexId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [
                {
                  name: "CODEX_HOME",
                  value: NodePath.join(home, "codex-main"),
                  sensitive: false,
                },
              ],
            },
          },
        };

        const layer = buildAttributionLayer({ home, prefix: "state", settings });
        const context = yield* Layer.build(layer);
        const usage = yield* UsageService.make.pipe(Effect.provideContext(context));
        const usageQuotaHistory = Context.get(
          context,
          UsageQuotaHistoryService.UsageQuotaHistoryService,
        );
        const serverSettings = Context.get(context, ServerSettings.ServerSettingsService);

        // Seed:
        // - "primary" complete 5h cycle [01:00Z, 06:00Z): started at 01:05Z (within 15m of start)
        //   and ended at 05:55Z (within 15m of 06:00Z reset), peak 20%, lastUsedPercent 15%.
        // - "partial-win" mid-cycle observation at 05:50Z only -> completeness "partial" when closed.
        const oldProviderStart = makeProvider({
          instanceId: "codex-main",
          driver: "codex",
          checkedAt: "2026-12-10T01:05:00Z",
          email: "dev@example.com",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5h Session",
              usedPercent: 20,
              resetsAt: "2026-12-10T06:00:00Z",
              windowDurationMins: 300,
            },
          ],
        });
        yield* usageQuotaHistory.recordProviderSnapshot(oldProviderStart, {
          nowMs: Date.parse("2026-12-10T01:05:00Z"),
        });
        const oldDrop = makeProvider({
          ...oldProviderStart,
          checkedAt: "2026-12-10T05:55:00Z",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5h Session",
              usedPercent: 15,
              resetsAt: "2026-12-10T06:00:00Z",
              windowDurationMins: 300,
            },
            {
              id: "partial-win",
              kind: "session",
              label: "Partial Closed",
              usedPercent: 12,
              resetsAt: "2026-12-10T06:00:00Z",
              windowDurationMins: 300,
            },
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 44,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 10_080,
            },
          ],
        });
        yield* usageQuotaHistory.recordProviderSnapshot(oldDrop, {
          nowMs: Date.parse("2026-12-10T05:55:00Z"),
        });

        // Roll over -> closes old 5h cycle as "complete", partial-win as "partial",
        // and opens new live 5h + 7d + <1% cycles.
        const liveProvider = makeProvider({
          instanceId: "codex-main",
          driver: "codex",
          checkedAt: "2026-12-10T09:50:00Z",
          email: "dev@example.com",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5h Session",
              usedPercent: 10,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 300,
            },
            {
              id: "partial-win",
              kind: "session",
              label: "Partial Closed",
              usedPercent: 0,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 300,
            },
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 50,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 10_080,
            },
            {
              id: "minor",
              kind: "other",
              label: "Sub-1%",
              usedPercent: 0.5,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 300,
            },
          ],
        });
        yield* usageQuotaHistory.recordProviderSnapshot(liveProvider, {
          nowMs: Date.parse("2026-12-10T09:50:00Z"),
        });

        const sql = Context.get(context, SqlClient.SqlClient);
        const threadId = ThreadId.make("spend");
        const started = "2026-12-10T06:00:00.000Z";
        yield* sql`INSERT INTO orchestration_v2_projection_threads
            (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
            VALUES (${threadId},'project','test','codex','auto','default',${started},${started},'{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
            (provider_thread_id,thread_id,provider_instance_id,provider,status,updated_at,payload_json)
            VALUES ('pt',${threadId},${codexId},'codex','ready',${started},'{"nativeThreadRef":{"nativeId":"codex-session"}}')`;
        const spend = yield* readThreadSpend(
          { threadId, timeZone: "UTC" },
          {
            sql,
            usageQuotaHistory,
            usage,
            serverSettings,
            providerRegistry: {
              getProviders: Effect.succeed([
                { ...liveProvider, auth: { ...liveProvider.auth, label: "Pro" } },
              ]),
            },
            usageLimitSources: { current: Effect.succeed([]) },
          },
        );
        assert.deepStrictEqual(spend.total.shares, [
          { provider: "codex", window: "weekly", percent: 6, monthlyUsd: 200 },
        ]);
        assert.deepStrictEqual(spend.today, spend.total);
        // Default call with includeTokenEfficiency omitted skips attribution overhead.
        const plain = yield* readUsageQuotaHistoryWithEfficiency(undefined, {
          usageQuotaHistory,
          usage,
          providerRegistry: { getProviders: Effect.succeed([liveProvider]) },
          usageLimitSources: { current: Effect.succeed([]) },
          serverSettings,
        });
        assert.isUndefined(plain.windowEfficiencies);
        assert.isUndefined(plain.comparisonUsage);
        assert.isTrue(plain.cycles.every((cycle) => cycle.tokenEfficiency === undefined));

        // Enriched call returns live estimates + completed cycle estimate + open partial unavailable.
        const enriched = yield* readUsageQuotaHistoryWithEfficiency(
          {
            includeTokenEfficiency: true,
            includeSnapshots: false,
            comparisonTimeZone: "Asia/Jakarta",
          },
          {
            usageQuotaHistory,
            usage,
            providerRegistry: { getProviders: Effect.succeed([liveProvider]) },
            usageLimitSources: { current: Effect.succeed([]) },
            serverSettings,
          },
        );

        const effPrimary = enriched.windowEfficiencies?.find((w) => w.windowId === "primary");
        assert.deepStrictEqual(enriched.snapshots, []);
        assert.isFalse("comparisonIntervals" in enriched);
        assert.strictEqual(enriched.comparisonUsage?.length, 4 * 23);
        const secondary = enriched.comparisonUsage?.filter((row) => row.windowId === "secondary");
        const today = secondary?.filter((row) => row.period === "daily").at(-1);
        assert.strictEqual(today?.startedAt, "2026-12-09T17:00:00.000Z");
        assert.strictEqual(today?.endedAt, enriched.generatedAt);
        assert.strictEqual(today?.usedPercent, 6);
        assert.isTrue(today?.partial);
        for (const period of ["5h", "12h", "weekly"]) {
          assert.deepStrictEqual(
            secondary?.filter((row) => row.period === period).at(-1)?.tokenEfficiency,
            today?.tokenEfficiency,
          );
        }
        assert.deepStrictEqual(today?.tokenEfficiency, {
          kind: "estimate",
          tokensPerPercent: 3_000_000,
          tokens: 18_000_000,
          percentUsed: 6,
          windowStart: "2026-12-10T05:55:00.000Z",
          windowEnd: "2026-12-10T09:50:00.000Z",
        });
        assert.deepStrictEqual(effPrimary?.tokenEfficiency, {
          kind: "estimate",
          tokensPerPercent: 1_800_000,
          tokens: 18_000_000,
          percentUsed: 10,
          windowStart: "2026-12-10T07:00:00.000Z",
          windowEnd: "2026-12-10T10:00:00.000Z",
        });

        const effWeekly = enriched.windowEfficiencies?.find((w) => w.windowId === "secondary");
        assert.deepStrictEqual(effWeekly?.tokenEfficiency, {
          kind: "estimate",
          tokensPerPercent: 420_000,
          tokens: 21_000_000,
          percentUsed: 50,
          windowStart: "2026-12-03T12:00:00.000Z",
          windowEnd: "2026-12-10T10:00:00.000Z",
        });

        const effMinor = enriched.windowEfficiencies?.find((w) => w.windowId === "minor");
        assert.deepStrictEqual(effMinor?.tokenEfficiency, {
          kind: "unavailable",
          reason: "below_min_percent",
        });

        assert.deepStrictEqual(effPrimary?.comparison, {
          kind: "comparison",
          currentTokensPerPercent: 1_800_000,
          previousTokensPerPercent: 200_000,
          absoluteChange: 1_600_000,
          percentChange: 800,
          direction: "up",
          partial: true,
        });

        // Completed prior cycle used lastUsedPercent (15%) with 3M tokens => 200k tokens/1%.
        const closedCycle = enriched.cycles.find(
          (cycle) => cycle.windowId === "primary" && cycle.closedAt !== null,
        );
        assert.strictEqual(closedCycle?.lastUsedPercent, 15);
        assert.deepStrictEqual(closedCycle?.tokenEfficiency, {
          kind: "estimate",
          tokensPerPercent: 200_000,
          tokens: 3_000_000,
          percentUsed: 15,
          windowStart: "2026-12-10T01:00:00.000Z",
          windowEnd: "2026-12-10T06:00:00.000Z",
        });
        assert.deepStrictEqual(closedCycle?.comparison, {
          kind: "not_comparable",
          reason: "no_previous_cycle",
        });

        // Open complete cycle mirrors live window estimate ("So far") + partial comparison vs prior cycle.
        const openCycle = enriched.cycles.find(
          (cycle) => cycle.windowId === "primary" && cycle.closedAt === null,
        );
        assert.deepStrictEqual(openCycle?.tokenEfficiency, effPrimary?.tokenEfficiency);
        assert.deepStrictEqual(openCycle?.comparison, {
          kind: "comparison",
          currentTokensPerPercent: 1_800_000,
          previousTokensPerPercent: 200_000,
          absoluteChange: 1_600_000,
          percentChange: 800,
          direction: "up",
          partial: true,
        });

        // Closed partial cycle still returns incomplete_history, and the new 0% cycle after it
        // reports incomplete_previous_cycle rather than comparing against an incomplete baseline.
        const partialClosedCycle = enriched.cycles.find(
          (cycle) => cycle.windowId === "partial-win" && cycle.closedAt !== null,
        );
        assert.strictEqual(partialClosedCycle?.completeness, "partial");
        assert.deepStrictEqual(partialClosedCycle?.tokenEfficiency, {
          kind: "unavailable",
          reason: "incomplete_history",
        });
        const partialOpenCycle = enriched.cycles.find(
          (cycle) => cycle.windowId === "partial-win" && cycle.closedAt === null,
        );
        assert.deepStrictEqual(partialOpenCycle?.tokenEfficiency, {
          kind: "unavailable",
          reason: "below_min_percent",
        });
        assert.deepStrictEqual(partialOpenCycle?.comparison, {
          kind: "not_comparable",
          reason: "incomplete_previous_cycle",
        });
        // A configured source can take the usual CLI id. Ownership follows the built-in source.
        const managed = {
          driver: ProviderDriverKind.make("codex"),
          config: { setupMode: "managed", homePath: NodePath.join(home, "codex-main") },
          enabled: true,
        };
        yield* serverSettings.updateSettings({
          providerInstances: { [codexId]: { ...managed, usageAccess: "allowed" } },
        });
        const cli = (checkedAt: string, usedPercent: number): UsageLimitSourceSnapshot => ({
          id: UsageLimitSourceId.make("codex-cli-"),
          kind: "codexCli",
          label: "CLI",
          checkedAt,
          accounts: [],
          quotaAccounts: [
            {
              id: "local",
              label: "Local",
              plan: "Pro",
              windows: [
                {
                  id: "weekly",
                  label: "Weekly",
                  kind: "weekly",
                  usedPercent,
                  resetsAt: "2026-12-15T12:00:00Z",
                },
              ],
            },
          ],
        });
        const reading = cli("2026-12-10T09:50:00Z", 9);
        for (const source of [cli(started, 3), reading]) {
          yield* usageQuotaHistory.recordLimitSourceSnapshot(source, {
            nowMs: Date.parse(source.checkedAt),
          });
        }
        const readSpend = readThreadSpend(
          { threadId, timeZone: "UTC" },
          {
            sql,
            usageQuotaHistory,
            usage,
            serverSettings,
            providerRegistry: { getProviders: Effect.succeed([]) },
            usageLimitSources: { current: Effect.succeed([reading]) },
          },
        );
        assert.deepStrictEqual((yield* readSpend).total.shares, spend.total.shares);
        yield* serverSettings.updateSettings({
          providerInstances: { [codexId]: { ...managed, usageAccess: "denied" } },
        });
        assert.isEmpty((yield* readSpend).total.shares);
      }),
  );

  it.effect(
    "enforces per-account isolation, shared-dir ambiguity, denied access, usage_outside_t3, epoch rotation, and Antigravity partial",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-quota-eff-edge-")),
        );
        yield* removeHomeOnExit(home);
        yield* TestClock.setTime(Date.parse("2026-12-10T10:00:00Z"));
        const workDir = NodePath.join(home, "codex-work");
        const personalDir = NodePath.join(home, "codex-personal");
        const claudeDir = NodePath.join(home, "claude-main");
        const emptyCodexDir = NodePath.join(home, "codex-outside");
        const agDir = NodePath.join(home, "ag-empty", "conversations");
        yield* Effect.promise(() =>
          Promise.all([
            NodeFSP.mkdir(NodePath.join(workDir, "sessions", "2026", "12", "10"), {
              recursive: true,
            }),
            NodeFSP.mkdir(NodePath.join(personalDir, "sessions", "2026", "12", "10"), {
              recursive: true,
            }),
            NodeFSP.mkdir(NodePath.join(claudeDir, "projects", "proj-a"), { recursive: true }),
            NodeFSP.mkdir(agDir, { recursive: true }),
          ]),
        );

        yield* Effect.promise(() =>
          Promise.all([
            NodeFSP.writeFile(
              NodePath.join(workDir, "sessions", "2026", "12", "10", "w.jsonl"),
              writeCodexLine({
                timestamp: "2026-12-10T08:00:00Z",
                model: "gpt-5.3-codex",
                turnId: "work-turn",
                totalTokens: 10_000_000,
              }),
              "utf8",
            ),
            NodeFSP.writeFile(
              NodePath.join(personalDir, "sessions", "2026", "12", "10", "p.jsonl"),
              writeCodexLine({
                timestamp: "2026-12-10T08:00:00Z",
                model: "gpt-5.3-codex",
                turnId: "personal-turn",
                totalTokens: 20_000_000,
              }),
              "utf8",
            ),
            NodeFSP.writeFile(
              NodePath.join(claudeDir, "projects", "proj-a", "c.jsonl"),
              writeClaudeLine({
                id: "sonnet-1",
                timestamp: "2026-12-10T08:30:00Z",
                model: "claude-sonnet-4-5",
                inputTokens: 1_000_000,
                outputTokens: 500_000,
              }) +
                writeClaudeLine({
                  id: "opus-1",
                  timestamp: "2026-12-10T08:45:00Z",
                  model: "claude-opus-4-6",
                  inputTokens: 2_000_000,
                  outputTokens: 1_000_000,
                }),
              "utf8",
            ),
          ]),
        );

        // Seed Antigravity DB file with zero extractable usage tables -> status: "partial", scannedFiles: 0.
        const db = new NodeSqlite.DatabaseSync(NodePath.join(agDir, "empty.db"));
        try {
          db.exec("CREATE TABLE other (id INTEGER)");
        } finally {
          db.close();
        }

        const settings: Partial<ServerSettingsContract> = {
          providerInstances: {
            [ProviderInstanceId.make("codex-work")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [{ name: "CODEX_HOME", value: workDir, sensitive: false }],
            },
            // Second instance sharing workDir with conflicting identity -> account_mismatch
            [ProviderInstanceId.make("codex-shared-other")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [{ name: "CODEX_HOME", value: workDir, sensitive: false }],
            },
            [ProviderInstanceId.make("codex-personal")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [{ name: "CODEX_HOME", value: personalDir, sensitive: false }],
            },
            [ProviderInstanceId.make("codex-denied")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "denied",
              environment: [{ name: "CODEX_HOME", value: personalDir, sensitive: false }],
            },
            [ProviderInstanceId.make("codex-outside")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [{ name: "CODEX_HOME", value: emptyCodexDir, sensitive: false }],
            },
            [ProviderInstanceId.make("claude-main")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              usageAccess: "allowed",
              environment: [{ name: "CLAUDE_CONFIG_DIR", value: claudeDir, sensitive: false }],
            },
            [ProviderInstanceId.make("antigravity-main")]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              usageAccess: "allowed",
              environment: [
                {
                  name: "ANTIGRAVITY_DATA_DIR",
                  value: NodePath.join(home, "ag-empty"),
                  sensitive: false,
                },
              ],
            },
          },
        };

        const layer = buildAttributionLayer({ home, prefix: "state", settings });
        const context = yield* Layer.build(layer);
        const usage = yield* UsageService.make.pipe(Effect.provideContext(context));
        const usageQuotaHistory = Context.get(
          context,
          UsageQuotaHistoryService.UsageQuotaHistoryService,
        );
        const serverSettings = Context.get(context, ServerSettings.ServerSettingsService);

        const workProvider = makeProvider({
          instanceId: "codex-work",
          driver: "codex",
          checkedAt: "2026-12-10T09:50:00Z",
          email: "work@example.com",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5h",
              usedPercent: 10,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 300,
            },
          ],
        });
        const sharedOtherProvider = makeProvider({
          instanceId: "codex-shared-other",
          driver: "codex",
          checkedAt: "2026-12-10T09:50:00Z",
          email: "other@example.com",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5h",
              usedPercent: 10,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 300,
            },
          ],
        });
        const personalProvider = makeProvider({
          instanceId: "codex-personal",
          driver: "codex",
          checkedAt: "2026-12-10T09:50:00Z",
          email: "personal@example.com",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5h",
              usedPercent: 10,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 300,
            },
          ],
        });
        const deniedProvider = makeProvider({
          instanceId: "codex-denied",
          driver: "codex",
          checkedAt: "2026-12-10T09:50:00Z",
          email: "denied@example.com",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5h",
              usedPercent: 10,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 300,
            },
          ],
        });
        const outsideProvider = makeProvider({
          instanceId: "codex-outside",
          driver: "codex",
          checkedAt: "2026-12-10T09:50:00Z",
          email: "outside@example.com",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5h",
              usedPercent: 25,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 300,
            },
          ],
        });
        const claudeProvider = makeProvider({
          instanceId: "claude-main",
          driver: "claudeAgent",
          checkedAt: "2026-12-10T09:50:00Z",
          email: "claude@example.com",
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "5h",
              usedPercent: 10,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 300,
            },
            {
              id: "seven_day_sonnet",
              kind: "weekly",
              label: "Weekly Sonnet",
              usedPercent: 10,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 10_080,
            },
          ],
        });
        const antigravityProvider = makeProvider({
          instanceId: "antigravity-main",
          driver: "antigravity",
          checkedAt: "2026-12-10T09:50:00Z",
          windows: [
            {
              id: "gemini-pro",
              kind: "session",
              label: "Gemini",
              usedPercent: 15,
              resetsAt: "2026-12-10T12:00:00Z",
              windowDurationMins: 300,
            },
          ],
        });

        // Simulate epoch rotation on claude-main inside the current 5h window? First test clean without rotation,
        // then test rotation below!
        const liveProviders = [
          workProvider,
          sharedOtherProvider,
          personalProvider,
          deniedProvider,
          outsideProvider,
          claudeProvider,
          antigravityProvider,
        ];
        const res1 = yield* readUsageQuotaHistoryWithEfficiency(
          { includeTokenEfficiency: true },
          {
            usageQuotaHistory,
            usage,
            providerRegistry: { getProviders: Effect.succeed(liveProviders) },
            usageLimitSources: { current: Effect.succeed([]) },
            serverSettings,
          },
        );

        const findEff = (target: string, windowId: string) =>
          res1.windowEfficiencies?.find(
            (w) => w.scopeTargetKey === target && w.windowId === windowId,
          )?.tokenEfficiency;

        // Shared dir across codex-work and codex-shared-other triggers account_mismatch on both.
        assert.deepStrictEqual(findEff("provider:codex-work", "primary"), {
          kind: "unavailable",
          reason: "account_mismatch",
        });
        assert.deepStrictEqual(findEff("provider:codex-shared-other", "primary"), {
          kind: "unavailable",
          reason: "account_mismatch",
        });
        // codex-personal is cleanly isolated (even though codex-denied also referenced personalDir,
        // codex-denied has usageAccess: "denied" -> ignored by directory sharing and returns tokens_missing itself).
        assert.deepStrictEqual(findEff("provider:codex-personal", "primary"), {
          kind: "estimate",
          tokensPerPercent: 2_000_000,
          tokens: 20_000_000,
          percentUsed: 10,
          windowStart: "2026-12-10T07:00:00.000Z",
          windowEnd: "2026-12-10T10:00:00.000Z",
        });
        assert.deepStrictEqual(findEff("provider:codex-denied", "primary"), {
          kind: "unavailable",
          reason: "tokens_missing",
        });
        assert.deepStrictEqual(findEff("provider:codex-outside", "primary"), {
          kind: "unavailable",
          reason: "usage_outside_t3",
        });
        // Claude scoped window isolation: 5h sums Sonnet + Opus = 4.5M -> 450K/1%;
        // seven_day_sonnet sums ONLY Sonnet = 1.5M -> 150K/1%.
        assert.deepStrictEqual(findEff("provider:claude-main", "five_hour"), {
          kind: "estimate",
          tokensPerPercent: 450_000,
          tokens: 4_500_000,
          percentUsed: 10,
          windowStart: "2026-12-10T07:00:00.000Z",
          windowEnd: "2026-12-10T10:00:00.000Z",
        });
        assert.deepStrictEqual(findEff("provider:claude-main", "seven_day_sonnet"), {
          kind: "estimate",
          tokensPerPercent: 150_000,
          tokens: 1_500_000,
          percentUsed: 10,
          windowStart: "2026-12-03T12:00:00.000Z",
          windowEnd: "2026-12-10T10:00:00.000Z",
        });
        // Antigravity empty DB extraction -> tokens_missing.
        assert.deepStrictEqual(findEff("provider:antigravity-main", "gemini-pro"), {
          kind: "unavailable",
          reason: "tokens_missing",
        });

        // Record an overlapping auth transition on codex-personal inside [07:00Z, 10:00Z) -> flips to account_mismatch.
        yield* usageQuotaHistory.recordProviderSnapshot(personalProvider, {
          nowMs: Date.parse("2026-12-10T08:10:00Z"),
        });
        yield* usageQuotaHistory.recordAuthTransition({
          scopeTargetKey: "provider:codex-personal",
          event: "onSignedIn",
          occurredAt: "2026-12-10T08:30:00Z",
          identity: { email: "personal@example.com" },
        });
        yield* usageQuotaHistory.recordProviderSnapshot(personalProvider, {
          nowMs: Date.parse("2026-12-10T09:50:00Z"),
        });

        const res2 = yield* readUsageQuotaHistoryWithEfficiency(
          { includeTokenEfficiency: true, sinceTime: "2026-12-10T09:00:00Z" },
          {
            usageQuotaHistory,
            usage,
            providerRegistry: { getProviders: Effect.succeed([personalProvider]) },
            usageLimitSources: { current: Effect.succeed([]) },
            serverSettings,
          },
        );
        // Even when sinceTime filters out the 08:30 cycle from returned cycles,
        // attribution still detects the overlapping prior-epoch cycle inside [07:00Z, 10:00Z).
        assert.deepStrictEqual(
          res2.windowEfficiencies?.find(
            (w) => w.scopeTargetKey === "provider:codex-personal" && w.windowId === "primary",
          )?.tokenEfficiency,
          { kind: "unavailable", reason: "account_mismatch" },
        );
      }),
  );

  it.effect(
    "attributes single CLIProxy hub account by endpoint, marks multi-account hub pools ambiguous, and isolates Cursor windows",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-quota-eff-hub-")),
        );
        yield* removeHomeOnExit(home);
        yield* TestClock.setTime(Date.parse("2026-12-10T10:00:00Z"));
        const singleHubId = UsageLimitSourceId.make("hub-single");
        const multiHubId = UsageLimitSourceId.make("hub-multi");
        const claudeSingleId = ProviderInstanceId.make("claude-single");
        const codexPooledId = ProviderInstanceId.make("codex-pooled");
        const cursorOkId = ProviderInstanceId.make("cursor-ok");
        const cursorNoKeyId = ProviderInstanceId.make("cursor-nokey");

        const settings: Partial<ServerSettingsContract> = {
          providerInstances: {
            [claudeSingleId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              usageAccess: "allowed",
            },
            [codexPooledId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
            },
            [cursorOkId]: {
              driver: ProviderDriverKind.make("cursor"),
              enabled: true,
              usageAccess: "allowed",
            },
            [cursorNoKeyId]: {
              driver: ProviderDriverKind.make("cursor"),
              enabled: true,
              usageAccess: "allowed",
            },
          },
          usageLimitSources: {
            [singleHubId]: {
              kind: "cliproxy",
              url: "http://127.0.0.1:8317",
              managementKey: "k",
              enabled: true,
            },
            [multiHubId]: {
              kind: "cliproxy",
              url: "http://127.0.0.1:8318",
              managementKey: "k",
              enabled: true,
            },
          },
        };

        const layer = buildAttributionLayer({ home, prefix: "state", settings });
        const context = yield* Layer.build(layer);
        const usageQuotaHistory = Context.get(
          context,
          UsageQuotaHistoryService.UsageQuotaHistoryService,
        );
        const serverSettings = Context.get(context, ServerSettings.ServerSettingsService);

        const hubSnapshots: UsageLimitSourceSnapshot[] = [
          {
            id: singleHubId,
            kind: "cliproxy",
            label: "Single Hub",
            origin: "http://127.0.0.1:8317",
            endpoint: "http://127.0.0.1:8317",
            checkedAt: "2026-12-10T09:50:00Z",
            accounts: [
              {
                id: "acct-claude.json",
                driver: ProviderDriverKind.make("claudeAgent"),
                email: "hub-claude@example.com",
                plan: "Pro",
                usageLimits: {
                  checkedAt: "2026-12-10T09:50:00Z",
                  windows: [
                    {
                      id: "five_hour",
                      kind: "session",
                      label: "5h",
                      usedPercent: 10,
                      resetsAt: "2026-12-10T12:00:00Z",
                      windowDurationMins: 300,
                    },
                  ],
                },
              },
            ],
          },
          {
            id: multiHubId,
            kind: "cliproxy",
            label: "Pool Hub",
            origin: "http://127.0.0.1:8318",
            endpoint: "http://127.0.0.1:8318",
            checkedAt: "2026-12-10T09:50:00Z",
            accounts: [
              {
                id: "pool-a.json",
                driver: ProviderDriverKind.make("codex"),
                email: "pool-a@example.com",
                usageLimits: {
                  checkedAt: "2026-12-10T09:50:00Z",
                  windows: [
                    {
                      id: "primary",
                      kind: "session",
                      label: "5h",
                      usedPercent: 12,
                      resetsAt: "2026-12-10T12:00:00Z",
                      windowDurationMins: 300,
                    },
                  ],
                },
              },
              {
                id: "pool-b.json",
                driver: ProviderDriverKind.make("codex"),
                email: "pool-b@example.com",
                usageLimits: {
                  checkedAt: "2026-12-10T09:50:00Z",
                  windows: [
                    {
                      id: "primary",
                      kind: "session",
                      label: "5h",
                      usedPercent: 18,
                      resetsAt: "2026-12-10T12:00:00Z",
                      windowDurationMins: 300,
                    },
                  ],
                },
              },
            ],
          },
        ];

        const providers: ServerProvider[] = [
          makeProvider({
            instanceId: "claude-single",
            driver: "claudeAgent",
            checkedAt: "2026-12-10T09:50:00Z",
            endpoint: "http://127.0.0.1:8317",
            windows: [],
          }),
          makeProvider({
            instanceId: "codex-pooled",
            driver: "codex",
            checkedAt: "2026-12-10T09:50:00Z",
            endpoint: "http://127.0.0.1:8318",
            windows: [],
          }),
          makeProvider({
            instanceId: "cursor-ok",
            driver: "cursor",
            checkedAt: "2026-12-10T09:50:00Z",
            windows: [
              {
                id: "autoPercentUsed",
                kind: "monthly",
                label: "Cursor Models",
                usedPercent: 10,
                resetsAt: "2026-12-15T00:00:00Z",
                windowDurationMins: 43_200,
              },
              {
                id: "apiPercentUsed",
                kind: "monthly",
                label: "Other Models",
                usedPercent: 20,
                resetsAt: "2026-12-15T00:00:00Z",
                windowDurationMins: 43_200,
              },
            ],
          }),
          makeProvider({
            instanceId: "cursor-nokey",
            driver: "cursor",
            checkedAt: "2026-12-10T09:50:00Z",
            windows: [
              {
                id: "totalPercentUsed",
                kind: "monthly",
                label: "Overall",
                usedPercent: 30,
                resetsAt: "2026-12-15T00:00:00Z",
                windowDurationMins: 43_200,
              },
            ],
          }),
        ];

        const res = yield* readUsageQuotaHistoryWithEfficiency(
          { includeTokenEfficiency: true },
          {
            usageQuotaHistory,
            usage: {
              queryTokenAttribution: () =>
                Effect.succeed({
                  records: [
                    {
                      provider: "claude",
                      timestampMs: Date.parse("2026-12-10T08:00:00Z"),
                      model: "claude-sonnet-4-5",
                      tokens: 5_000_000,
                      instanceIds: [claudeSingleId],
                      sourceDir: "/fake/claude-single",
                    },
                    {
                      provider: "codex",
                      timestampMs: Date.parse("2026-12-10T08:00:00Z"),
                      model: "gpt-5.3-codex",
                      tokens: 4_000_000,
                      instanceIds: [codexPooledId],
                      sourceDir: "/fake/codex-pooled",
                    },
                    {
                      provider: "cursor",
                      timestampMs: Date.parse("2026-12-10T08:00:00Z"),
                      model: "composer-1",
                      tokens: 1_000_000,
                      instanceIds: [cursorOkId],
                      sourceDir: "cursor://account/ok",
                    },
                    {
                      provider: "cursor",
                      timestampMs: Date.parse("2026-12-10T08:00:00Z"),
                      model: "claude-4.5-sonnet",
                      tokens: 4_000_000,
                      instanceIds: [cursorOkId],
                      sourceDir: "cursor://account/ok",
                    },
                  ],
                  sources: [
                    {
                      provider: "claude",
                      dir: "/fake/claude-single",
                      status: "ok",
                      scannedFiles: 1,
                      malformedRecords: [],
                      refreshing: false,
                      instanceIds: [claudeSingleId],
                    },
                    {
                      provider: "codex",
                      dir: "/fake/codex-pooled",
                      status: "ok",
                      scannedFiles: 1,
                      malformedRecords: [],
                      refreshing: false,
                      instanceIds: [codexPooledId],
                    },
                    {
                      provider: "cursor",
                      dir: "cursor://account/ok",
                      status: "ok",
                      scannedFiles: 1,
                      malformedRecords: [],
                      refreshing: false,
                      instanceIds: [cursorOkId],
                    },
                  ],
                  dirsByInstanceId: new Map([
                    [claudeSingleId, ["/fake/claude-single"]],
                    [codexPooledId, ["/fake/codex-pooled"]],
                    [cursorOkId, ["cursor://account/ok"]],
                  ]),
                }),
            },
            providerRegistry: { getProviders: Effect.succeed(providers) },
            usageLimitSources: { current: Effect.succeed(hubSnapshots) },
            serverSettings,
          },
        );

        const findEff = (target: string, windowId: string) =>
          res.windowEfficiencies?.find(
            (w) => w.scopeTargetKey === target && w.windowId === windowId,
          )?.tokenEfficiency;

        // The hub account's reported plan travels with its window efficiency for price detection.
        const hubEntry = res.windowEfficiencies?.find(
          (w) => w.scopeTargetKey === "usageLimitSource:hub-single:acct-claude.json",
        );
        assert.strictEqual(hubEntry?.plan, "Pro");
        const providerEntry = res.windowEfficiencies?.find(
          (w) => w.scopeTargetKey === "provider:cursor-ok",
        );
        assert.isUndefined(providerEntry?.plan);

        assert.deepStrictEqual(
          findEff("usageLimitSource:hub-single:acct-claude.json", "five_hour"),
          {
            kind: "estimate",
            tokensPerPercent: 500_000,
            tokens: 5_000_000,
            percentUsed: 10,
            windowStart: "2026-12-10T07:00:00.000Z",
            windowEnd: "2026-12-10T10:00:00.000Z",
          },
        );
        assert.deepStrictEqual(findEff("usageLimitSource:hub-multi:pool-a.json", "primary"), {
          kind: "unavailable",
          reason: "account_mismatch",
        });
        assert.deepStrictEqual(findEff("usageLimitSource:hub-multi:pool-b.json", "primary"), {
          kind: "unavailable",
          reason: "account_mismatch",
        });
        assert.deepStrictEqual(findEff("provider:cursor-ok", "autoPercentUsed"), {
          kind: "estimate",
          tokensPerPercent: 100_000,
          tokens: 1_000_000,
          percentUsed: 10,
          windowStart: "2026-11-15T00:00:00.000Z",
          windowEnd: "2026-12-10T10:00:00.000Z",
        });
        assert.deepStrictEqual(findEff("provider:cursor-ok", "apiPercentUsed"), {
          kind: "estimate",
          tokensPerPercent: 200_000,
          tokens: 4_000_000,
          percentUsed: 20,
          windowStart: "2026-11-15T00:00:00.000Z",
          windowEnd: "2026-12-10T10:00:00.000Z",
        });
        assert.deepStrictEqual(findEff("provider:cursor-nokey", "totalPercentUsed"), {
          kind: "unavailable",
          reason: "tokens_missing",
        });
      }),
  );

  it.effect(
    "suppresses phantom rolling 0% cycles non-destructively and enforces cycle comparison isolation",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-quota-phantom-zero-")),
        );
        yield* removeHomeOnExit(home);
        yield* TestClock.setTime(Date.parse("2026-12-10T11:30:00Z"));
        const agSessions = NodePath.join(home, "ag-main");
        const codexSessions = NodePath.join(home, "codex-seq", "sessions", "2026", "12", "10");
        yield* Effect.promise(() => NodeFSP.mkdir(agSessions, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(codexSessions, { recursive: true }));

        // Codex transcript tokens for closed C1 [00:00, 05:00) and closed C2 [05:00, 10:00)
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(codexSessions, "seq.jsonl"),
            writeCodexLine({
              timestamp: "2026-12-10T02:00:00Z",
              model: "gpt-5.4",
              turnId: "c1",
              totalTokens: 1_000_000,
            }) +
              writeCodexLine({
                timestamp: "2026-12-10T07:00:00Z",
                model: "gpt-5.4",
                turnId: "c2",
                totalTokens: 3_000_000,
              }),
            "utf8",
          ),
        );

        // Codex zero-baseline comparison: 2M tokens in live window after completed 0% cycle.
        const codexZeroSessions = NodePath.join(home, "codex-zero", "sessions", "2026", "12", "10");
        yield* Effect.promise(() => NodeFSP.mkdir(codexZeroSessions, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(codexZeroSessions, "zero.jsonl"),
            writeCodexLine({
              timestamp: "2026-12-10T10:30:00Z",
              model: "gpt-5.4",
              turnId: "z-live",
              totalTokens: 2_000_000,
            }),
            "utf8",
          ),
        );

        const agId = ProviderInstanceId.make("ag-main");
        const agLegacyId = ProviderInstanceId.make("ag-legacy");
        const codexSeqId = ProviderInstanceId.make("codex-seq");
        const codexZeroId = ProviderInstanceId.make("codex-zero");
        const settings: Partial<ServerSettingsContract> = {
          providerInstances: {
            [agId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              usageAccess: "allowed",
            },
            [agLegacyId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              usageAccess: "allowed",
              environment: [
                {
                  name: "ANTIGRAVITY_DATA_DIR",
                  value: NodePath.join(home, "ag-legacy"),
                  sensitive: false,
                },
              ],
            },
            [codexSeqId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [
                {
                  name: "CODEX_HOME",
                  value: NodePath.join(home, "codex-seq"),
                  sensitive: false,
                },
              ],
            },
            [codexZeroId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [
                {
                  name: "CODEX_HOME",
                  value: NodePath.join(home, "codex-zero"),
                  sensitive: false,
                },
              ],
            },
          },
        };

        const layer = buildAttributionLayer({ home, prefix: "state", settings });
        const context = yield* Layer.build(layer);
        const usage = yield* UsageService.make.pipe(Effect.provideContext(context));
        const usageQuotaHistory = Context.get(
          context,
          UsageQuotaHistoryService.UsageQuotaHistoryService,
        );
        const serverSettings = Context.get(context, ServerSettings.ServerSettingsService);
        const sql = Context.get(context, SqlClient.SqlClient);

        // Simulate Antigravity 5h idle rolling resetAt = now + 5h advancing across 6 hourly polls.
        for (let h = 1; h <= 6; h++) {
          const observedIso = `2026-12-10T0${h}:00:00Z`;
          const resetIso = `2026-12-10T0${h + 5}:00:00Z`
            .replace("T010", "T10")
            .replace("T011", "T11");
          yield* usageQuotaHistory.recordProviderSnapshot(
            makeProvider({
              instanceId: "ag-main",
              driver: "antigravity",
              checkedAt: observedIso,
              email: "ag@example.com",
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini 5-hour",
                  usedPercent: 0,
                  resetsAt: resetIso,
                  windowDurationMins: 300,
                },
              ],
            }),
            { nowMs: Date.parse(observedIso) },
          );
        }

        // First spend transitions 0% -> 4% before resetAt arrives: MUST stay in the SAME cycle.
        yield* usageQuotaHistory.recordProviderSnapshot(
          makeProvider({
            instanceId: "ag-main",
            driver: "antigravity",
            checkedAt: "2026-12-10T06:15:00Z",
            email: "ag@example.com",
            windows: [
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini 5-hour",
                usedPercent: 4,
                resetsAt: "2026-12-10T11:15:00Z",
                windowDurationMins: 300,
              },
            ],
          }),
          { nowMs: Date.parse("2026-12-10T06:15:00Z") },
        );

        const agHistory = yield* usageQuotaHistory.getHistory({
          scopeTargetKey: "provider:ag-main",
        });
        assert.strictEqual(agHistory.cycles.length, 1);
        assert.isNull(agHistory.cycles[0]?.closedAt);
        assert.strictEqual(agHistory.cycles[0]?.peakUsedPercent, 4);

        // Seed historical phantom 0% rows AND a real completed 0% cycle directly in SQLite.
        yield* sql`
            INSERT INTO usage_account_epochs (scope_target_key, epoch_id, identity_fingerprint, last_auth_status, updated_at)
            VALUES ('provider:ag-legacy', 'epoch-legacy', '{"email":"legacy@example.com","workspaceId":null,"credentialFingerprint":null}', 'authenticated', '2026-12-10T11:00:00.000Z')
          `;
        yield* sql`
            INSERT INTO usage_quota_cycles (
              source_kind, scope_target_key, account_scope_key, driver, window_id, window_kind, window_label,
              resets_at, window_duration_mins, started_at, closed_at, peak_used_percent, last_used_percent,
              last_observed_at, sample_count, completeness
            ) VALUES
              ('provider', 'provider:ag-legacy', 'epoch-legacy', 'antigravity', 'gemini-5h', 'session', 'Gemini 5-hour',
               '2026-12-10T06:00:00.000Z', 300, '2026-12-10T01:00:00.000Z', '2026-12-10T01:15:00.000Z', 0, 0,
               '2026-12-10T01:10:00.000Z', 2, 'partial'),
              ('provider', 'provider:ag-legacy', 'epoch-legacy', 'antigravity', 'gemini-5h', 'session', 'Gemini 5-hour',
               '2026-12-10T07:00:00.000Z', 300, '2026-12-10T02:00:00.000Z', '2026-12-10T07:05:00.000Z', 0, 0,
               '2026-12-10T07:00:00.000Z', 4, 'complete')
          `;

        const legacyFiltered = yield* readUsageQuotaHistoryWithEfficiency(
          { scopeTargetKey: "provider:ag-legacy", includeTokenEfficiency: true },
          {
            usageQuotaHistory,
            usage,
            providerRegistry: {
              getProviders: Effect.succeed([
                makeProvider({
                  instanceId: "ag-legacy",
                  driver: "antigravity",
                  checkedAt: "2026-12-10T11:25:00Z",
                  email: "legacy@example.com",
                  windows: [
                    {
                      id: "gemini-5h",
                      kind: "session",
                      label: "Gemini 5-hour",
                      usedPercent: 10,
                      resetsAt: "2026-12-10T12:00:00Z",
                      windowDurationMins: 300,
                    },
                  ],
                }),
              ]),
            },
            usageLimitSources: { current: Effect.succeed([]) },
            serverSettings,
          },
        );
        // Phantom closed row hidden non-destructively while SQLite rows stay untouched.
        assert.strictEqual(legacyFiltered.cycles.length, 1);
        assert.strictEqual(legacyFiltered.cycles[0]?.completeness, "complete");
        const rawLegacyCount = yield* sql<{ readonly cnt: number }>`
            SELECT COUNT(*) AS cnt FROM usage_quota_cycles WHERE scope_target_key = 'provider:ag-legacy'
          `;
        assert.strictEqual(rawLegacyCount[0]?.cnt, 2);

        // Valid estimate (200k tokens/1%) compared against completed 0% baseline yields below_min_percent, never +X vs 0.
        yield* sql`
            INSERT INTO usage_account_epochs (scope_target_key, epoch_id, identity_fingerprint, last_auth_status, updated_at)
            VALUES ('provider:codex-zero', 'epoch-zero', '{"email":"zero@example.com","workspaceId":null,"credentialFingerprint":null}', 'authenticated', '2026-12-10T11:00:00.000Z')
          `;
        yield* sql`
            INSERT INTO usage_quota_cycles (
              source_kind, scope_target_key, account_scope_key, driver, window_id, window_kind, window_label,
              resets_at, window_duration_mins, started_at, closed_at, peak_used_percent, last_used_percent,
              last_observed_at, sample_count, completeness
            ) VALUES (
              'provider', 'provider:codex-zero', 'epoch-zero', 'codex', 'primary', 'session', '5h',
              '2026-12-10T07:00:00.000Z', 300, '2026-12-10T02:00:00.000Z', '2026-12-10T07:05:00.000Z', 0, 0,
              '2026-12-10T07:00:00.000Z', 3, 'complete'
            )
          `;
        const zeroBaselineRes = yield* readUsageQuotaHistoryWithEfficiency(
          { scopeTargetKey: "provider:codex-zero", includeTokenEfficiency: true },
          {
            usageQuotaHistory,
            usage,
            providerRegistry: {
              getProviders: Effect.succeed([
                makeProvider({
                  instanceId: "codex-zero",
                  driver: "codex",
                  checkedAt: "2026-12-10T11:25:00Z",
                  email: "zero@example.com",
                  windows: [
                    {
                      id: "primary",
                      kind: "session",
                      label: "5h",
                      usedPercent: 10,
                      resetsAt: "2026-12-10T12:00:00Z",
                      windowDurationMins: 300,
                    },
                  ],
                }),
              ]),
            },
            usageLimitSources: { current: Effect.succeed([]) },
            serverSettings,
          },
        );
        assert.strictEqual(
          zeroBaselineRes.windowEfficiencies?.[0]?.tokenEfficiency.kind,
          "estimate",
        );
        assert.deepStrictEqual(zeroBaselineRes.windowEfficiencies?.[0]?.comparison, {
          kind: "not_comparable",
          reason: "below_min_percent",
        });

        // Sequential closed cycles C1 -> C2 across sinceTime + epoch rotation C3 isolation.
        const codexSeqSteps = [
          { at: "2026-12-10T00:05:00Z", reset: "2026-12-10T05:00:00Z", used: 10 },
          { at: "2026-12-10T04:55:00Z", reset: "2026-12-10T05:00:00Z", used: 10 },
          { at: "2026-12-10T05:05:00Z", reset: "2026-12-10T10:00:00Z", used: 15 },
          { at: "2026-12-10T09:55:00Z", reset: "2026-12-10T10:00:00Z", used: 15 },
          { at: "2026-12-10T10:05:00Z", reset: "2026-12-10T15:00:00Z", used: 5 },
        ];
        for (const step of codexSeqSteps) {
          yield* usageQuotaHistory.recordProviderSnapshot(
            makeProvider({
              instanceId: "codex-seq",
              driver: "codex",
              checkedAt: step.at,
              email: "one@example.com",
              windows: [
                {
                  id: "primary",
                  kind: "session",
                  label: "5h",
                  usedPercent: step.used,
                  resetsAt: step.reset,
                  windowDurationMins: 300,
                },
              ],
            }),
            { nowMs: Date.parse(step.at) },
          );
        }

        // Filter sinceTime after C1 closed; C2 MUST still compare against C1 (100k -> 200k => +100k / +100%).
        const sinceFiltered = yield* readUsageQuotaHistoryWithEfficiency(
          {
            scopeTargetKey: "provider:codex-seq",
            sinceTime: "2026-12-10T05:00:00Z",
            includeTokenEfficiency: true,
          },
          {
            usageQuotaHistory,
            usage,
            providerRegistry: { getProviders: Effect.succeed([]) },
            usageLimitSources: { current: Effect.succeed([]) },
            serverSettings,
          },
        );
        const closedC2 = sinceFiltered.cycles.find(
          (cycle) => cycle.resetsAt === "2026-12-10T10:00:00.000Z" && cycle.closedAt !== null,
        );
        assert.deepStrictEqual(closedC2?.tokenEfficiency, {
          kind: "estimate",
          tokensPerPercent: 200_000,
          tokens: 3_000_000,
          percentUsed: 15,
          windowStart: "2026-12-10T05:00:00.000Z",
          windowEnd: "2026-12-10T10:00:00.000Z",
        });
        assert.deepStrictEqual(closedC2?.comparison, {
          kind: "comparison",
          currentTokensPerPercent: 200_000,
          previousTokensPerPercent: 100_000,
          absoluteChange: 100_000,
          percentChange: 100,
          direction: "up",
          partial: false,
        });

        // Account switch MUST NOT compare against the old account's cycle.
        yield* usageQuotaHistory.recordAuthTransition({
          scopeTargetKey: "provider:codex-seq",
          event: "onSignedIn",
          occurredAt: "2026-12-10T10:30:00Z",
          identity: { email: "two@example.com" },
        });
        yield* usageQuotaHistory.recordProviderSnapshot(
          makeProvider({
            instanceId: "codex-seq",
            driver: "codex",
            checkedAt: "2026-12-10T11:00:00Z",
            email: "two@example.com",
            windows: [
              {
                id: "primary",
                kind: "session",
                label: "5h",
                usedPercent: 10,
                resetsAt: "2026-12-10T15:00:00Z",
                windowDurationMins: 300,
              },
            ],
          }),
          { nowMs: Date.parse("2026-12-10T11:00:00Z") },
        );
        const afterSwitch = yield* readUsageQuotaHistoryWithEfficiency(
          {
            scopeTargetKey: "provider:codex-seq",
            sinceTime: "2026-12-10T10:25:00Z",
            includeTokenEfficiency: true,
          },
          {
            usageQuotaHistory,
            usage,
            providerRegistry: { getProviders: Effect.succeed([]) },
            usageLimitSources: { current: Effect.succeed([]) },
            serverSettings,
          },
        );
        assert.deepStrictEqual(afterSwitch.cycles[0]?.comparison, {
          kind: "not_comparable",
          reason: "no_previous_cycle",
        });
      }),
  );

  it.effect(
    "computes per-model quota efficiencies from real snapshots and disk transcripts without splitting mixed intervals",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-quota-model-disk-")),
        );
        yield* removeHomeOnExit(home);
        yield* TestClock.setTime(Date.parse("2026-12-10T10:00:00Z"));
        const claudeDir = NodePath.join(home, "claude-disk", "projects", "proj-a");
        const codexApiDir = NodePath.join(home, "codex-api", "sessions", "2026", "12", "10");
        yield* Effect.promise(() => NodeFSP.mkdir(claudeDir, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(codexApiDir, { recursive: true }));

        // Interval 1 [06:00Z, 06:10Z): +2 pp, 1_900_000 sonnet + 100_000 opus (95% sonnet => pure >=90%).
        // Interval 2 [06:10Z, 06:20Z): +4 pp, 1_000_000 sonnet + 1_000_000 opus (50/50 => mixed, never split).
        const claudeLines =
          writeClaudeLine({
            id: "c-i1-sonnet",
            timestamp: "2026-12-10T06:02:00Z",
            model: "claude-sonnet-4-5",
            inputTokens: 1_500_000,
            outputTokens: 400_000,
          }) +
          writeClaudeLine({
            id: "c-i1-opus",
            timestamp: "2026-12-10T06:05:00Z",
            model: "claude-opus-4-6",
            inputTokens: 80_000,
            outputTokens: 20_000,
          }) +
          writeClaudeLine({
            id: "c-i2-sonnet",
            timestamp: "2026-12-10T06:12:00Z",
            model: "claude-sonnet-4-5",
            inputTokens: 800_000,
            outputTokens: 200_000,
          }) +
          writeClaudeLine({
            id: "c-i2-opus",
            timestamp: "2026-12-10T06:14:00Z",
            model: "claude-opus-4-6",
            inputTokens: 800_000,
            outputTokens: 200_000,
          });
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(claudeDir, "session.jsonl"), claudeLines, "utf8"),
        );

        // Separate Codex instance with no quota windows -> model reports no_quota_pool.
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(codexApiDir, "api.jsonl"),
            writeCodexLine({
              timestamp: "2026-12-10T08:00:00Z",
              model: "o3-pro-byok",
              turnId: "byok-1",
              totalTokens: 500_000,
            }),
            "utf8",
          ),
        );

        const claudeId = ProviderInstanceId.make("claude-disk");
        const codexApiId = ProviderInstanceId.make("codex-api");
        const settings: Partial<ServerSettingsContract> = {
          providerInstances: {
            [claudeId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              usageAccess: "allowed",
              environment: [
                {
                  name: "CLAUDE_CONFIG_DIR",
                  value: NodePath.join(home, "claude-disk"),
                  sensitive: false,
                },
              ],
            },
            [codexApiId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [
                {
                  name: "CODEX_HOME",
                  value: NodePath.join(home, "codex-api"),
                  sensitive: false,
                },
              ],
            },
          },
        };

        const layer = buildAttributionLayer({ home, prefix: "state", settings });
        const context = yield* Layer.build(layer);
        const usage = yield* UsageService.make.pipe(Effect.provideContext(context));
        const usageQuotaHistory = Context.get(
          context,
          UsageQuotaHistoryService.UsageQuotaHistoryService,
        );
        const serverSettings = Context.get(context, ServerSettings.ServerSettingsService);

        const claudePoll = (checkedAt: string, used5h: number, usedWeekly: number) =>
          makeProvider({
            instanceId: "claude-disk",
            driver: "claudeAgent",
            checkedAt,
            email: "claude@example.com",
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "5-hour session",
                usedPercent: used5h,
                resetsAt: "2026-12-10T11:00:00Z",
                windowDurationMins: 300,
              },
              {
                id: "seven_day",
                kind: "weekly",
                label: "Weekly",
                usedPercent: usedWeekly,
                resetsAt: "2026-12-17T06:00:00Z",
                windowDurationMins: 10_080,
              },
              {
                id: "seven_day_sonnet",
                kind: "weekly",
                label: "Weekly Sonnet",
                usedPercent: usedWeekly,
                resetsAt: "2026-12-17T06:00:00Z",
                windowDurationMins: 10_080,
              },
            ],
          });

        yield* usageQuotaHistory.recordProviderSnapshot(claudePoll("2026-12-10T06:00:00Z", 0, 0), {
          nowMs: Date.parse("2026-12-10T06:00:00Z"),
        });
        yield* usageQuotaHistory.recordProviderSnapshot(claudePoll("2026-12-10T06:10:00Z", 2, 1), {
          nowMs: Date.parse("2026-12-10T06:10:00Z"),
        });
        const latestClaude = claudePoll("2026-12-10T06:20:00Z", 6, 3);
        yield* usageQuotaHistory.recordProviderSnapshot(latestClaude, {
          nowMs: Date.parse("2026-12-10T06:20:00Z"),
        });

        const res = yield* readUsageQuotaHistoryWithEfficiency(
          {
            sinceTime: "2026-12-10T05:00:00Z",
            untilTime: "2026-12-10T10:00:00Z",
            includeSnapshots: false,
            includeTokenEfficiency: true,
            includeModelEfficiencies: true,
          },
          {
            usageQuotaHistory,
            usage,
            providerRegistry: { getProviders: Effect.succeed([latestClaude]) },
            usageLimitSources: { current: Effect.succeed([]) },
            serverSettings,
          },
        );

        // Did not request includeSnapshots -> keep snapshots array empty in response payload.
        assert.deepStrictEqual(res.snapshots, []);

        const sonnet = res.modelEfficiencies?.find(
          (entry) => entry.provider === "claude" && entry.model === "claude-sonnet-4-5",
        );
        assert.strictEqual(sonnet?.primary.windowId, "five_hour");
        assert.deepStrictEqual(sonnet?.primary.tokenEfficiency, {
          kind: "estimate",
          tokensPerPercent: 950_000,
          tokens: 1_900_000,
          percentUsed: 2,
          pureIntervals: 1,
          totalIntervals: 2,
        });
        assert.strictEqual(sonnet?.primary.poolEfficiency?.kind, "estimate");
        assert.isTrue((sonnet?.otherWindows.length ?? 0) >= 2);

        // Opus shared Interval 1 at 5% and Interval 2 at 50% -> MUST emit mixed_usage, never split.
        const opus = res.modelEfficiencies?.find(
          (entry) => entry.provider === "claude" && entry.model === "claude-opus-4-6",
        );
        assert.strictEqual(opus?.primary.windowId, "five_hour");
        assert.deepStrictEqual(opus?.primary.tokenEfficiency, {
          kind: "unavailable",
          reason: "mixed_usage",
        });

        // BYOK Codex model without quota pools emits no_quota_pool.
        const byok = res.modelEfficiencies?.find(
          (entry) => entry.provider === "codex" && entry.model === "o3-pro-byok",
        );
        assert.deepStrictEqual(byok?.primary.tokenEfficiency, {
          kind: "unavailable",
          reason: "no_quota_pool",
        });
      }),
  );

  it.effect(
    "ranks Antigravity 5h shortest pool first, isolates OpenCode Go vs BYOK and Pi, and supports Period compare",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-quota-ag-oc-models-")),
        );
        yield* removeHomeOnExit(home);
        yield* TestClock.setTime(Date.parse("2026-12-10T12:00:00Z"));
        const agId = ProviderInstanceId.make("ag-pro");
        const ocId = ProviderInstanceId.make("opencode-go");
        const piId = ProviderInstanceId.make("pi-main");
        const settings: Partial<ServerSettingsContract> = {
          providerInstances: {
            [agId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              usageAccess: "allowed",
            },
            [ocId]: {
              driver: ProviderDriverKind.make("opencode"),
              enabled: true,
              usageAccess: "allowed",
            },
            [piId]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              usageAccess: "allowed",
            },
          },
        };

        const layer = buildAttributionLayer({ home, prefix: "state", settings });
        const context = yield* Layer.build(layer);
        const usageQuotaHistory = Context.get(
          context,
          UsageQuotaHistoryService.UsageQuotaHistoryService,
        );
        const serverSettings = Context.get(context, ServerSettings.ServerSettingsService);

        const agPoll = (checkedAt: string, used5h: number, usedWeekly: number) =>
          makeProvider({
            instanceId: "ag-pro",
            driver: "antigravity",
            checkedAt,
            email: "ag-pro@example.com",
            windows: [
              {
                id: "gemini-weekly",
                kind: "weekly",
                label: "Gemini Weekly",
                usedPercent: usedWeekly,
                resetsAt: "2026-12-17T00:00:00Z",
                windowDurationMins: 10_080,
              },
              {
                id: "gemini-5h",
                kind: "session",
                label: "Antigravity Gemini · 5-hour",
                usedPercent: used5h,
                resetsAt: "2026-12-10T12:00:00Z",
                windowDurationMins: 300,
              },
            ],
          });

        const ocPoll = (checkedAt: string, used5h: number) =>
          makeProvider({
            instanceId: "opencode-go",
            driver: "opencode",
            checkedAt,
            email: "oc@example.com",
            windows: [
              {
                id: "go_5h",
                kind: "session",
                label: "OpenCode Go 5h",
                usedPercent: used5h,
                resetsAt: "2026-12-10T12:00:00Z",
                windowDurationMins: 300,
              },
            ],
          });

        // Period B [07:00Z, 09:00Z) and Period A [09:00Z, 12:00Z)
        for (const [at, g5, gw, o5] of [
          ["2026-12-10T07:00:00Z", 0, 0, 0],
          ["2026-12-10T08:00:00Z", 2, 1, 2],
          ["2026-12-10T09:00:00Z", 2, 1, 2],
          ["2026-12-10T10:00:00Z", 4, 2, 2],
          ["2026-12-10T11:00:00Z", 7, 3, 2],
        ] as const) {
          yield* usageQuotaHistory.recordProviderSnapshot(agPoll(at, g5, gw), {
            nowMs: Date.parse(at),
          });
          yield* usageQuotaHistory.recordProviderSnapshot(ocPoll(at, o5), {
            nowMs: Date.parse(at),
          });
        }

        const latestAg = agPoll("2026-12-10T11:00:00Z", 7, 3);
        const latestOc = ocPoll("2026-12-10T11:00:00Z", 2);

        const sharedRecords: ReadonlyArray<UsageService.UsageAttributedRecord> = [
          // Period B: 1M gemini-2.5-pro in [07:00, 08:00) (+2pp -> 500k / 1%)
          {
            provider: "antigravity",
            sourceDir: "/ag",
            timestampMs: Date.parse("2026-12-10T07:30:00Z"),
            model: "gemini-2.5-pro",
            tokens: 1_000_000,
            instanceIds: [agId],
          },
          // Period A: [09:00, 10:00) (+2pp) exact 90% dominance; [10:00, 11:00) (+3pp) 50/50 mixed
          {
            provider: "antigravity",
            sourceDir: "/ag",
            timestampMs: Date.parse("2026-12-10T09:10:00Z"),
            model: "gemini-2.5-pro",
            tokens: 1_800_000,
            instanceIds: [agId],
          },
          {
            provider: "antigravity",
            sourceDir: "/ag",
            timestampMs: Date.parse("2026-12-10T09:20:00Z"),
            model: "gemini-2.5-flash",
            tokens: 200_000,
            instanceIds: [agId],
          },
          {
            provider: "antigravity",
            sourceDir: "/ag",
            timestampMs: Date.parse("2026-12-10T10:10:00Z"),
            model: "gemini-2.5-pro",
            tokens: 900_000,
            instanceIds: [agId],
          },
          {
            provider: "antigravity",
            sourceDir: "/ag",
            timestampMs: Date.parse("2026-12-10T10:20:00Z"),
            model: "gemini-2.5-flash",
            tokens: 900_000,
            instanceIds: [agId],
          },
          // OpenCode Go vs BYOK + Pi non-quota provider
          {
            provider: "opencode",
            sourceDir: "/oc",
            timestampMs: Date.parse("2026-12-10T07:30:00Z"),
            model: "opencode-go/glm-5",
            rateModel: "opencode_go/glm-5",
            tokens: 800_000,
            instanceIds: [ocId],
          },
          {
            provider: "opencode",
            sourceDir: "/oc",
            timestampMs: Date.parse("2026-12-10T07:45:00Z"),
            model: "anthropic/claude-sonnet-4-6",
            tokens: 600_000,
            instanceIds: [ocId],
          },
          {
            provider: "pi",
            sourceDir: "/pi",
            timestampMs: Date.parse("2026-12-10T07:50:00Z"),
            model: "claude-sonnet-4-6",
            tokens: 300_000,
            instanceIds: [piId],
          },
        ];

        const mockUsage = {
          queryTokenAttribution: () =>
            Effect.succeed({
              records: sharedRecords,
              sources: [
                {
                  provider: "antigravity" as const,
                  dir: "/ag",
                  status: "ok" as const,
                  scannedFiles: 1,
                  malformedRecords: [],
                  refreshing: false,
                  instanceIds: [agId],
                },
                {
                  provider: "opencode" as const,
                  dir: "/oc",
                  status: "ok" as const,
                  scannedFiles: 1,
                  malformedRecords: [],
                  refreshing: false,
                  instanceIds: [ocId],
                },
                {
                  provider: "pi" as const,
                  dir: "/pi",
                  status: "ok" as const,
                  scannedFiles: 1,
                  malformedRecords: [],
                  refreshing: false,
                  instanceIds: [piId],
                },
              ],
              dirsByInstanceId: new Map([
                [agId, ["/ag"]],
                [ocId, ["/oc"]],
                [piId, ["/pi"]],
              ]),
            }),
        };

        const deps = {
          usageQuotaHistory,
          usage: mockUsage,
          providerRegistry: { getProviders: Effect.succeed([latestAg, latestOc]) },
          usageLimitSources: { current: Effect.succeed([]) },
          serverSettings,
        };

        const periodB = yield* readUsageQuotaHistoryWithEfficiency(
          {
            sinceTime: "2026-12-10T07:00:00Z",
            untilTime: "2026-12-10T09:00:00Z",
            includeTokenEfficiency: true,
            includeModelEfficiencies: true,
          },
          deps,
        );
        const periodA = yield* readUsageQuotaHistoryWithEfficiency(
          {
            sinceTime: "2026-12-10T09:00:00Z",
            untilTime: "2026-12-10T12:00:00Z",
            includeTokenEfficiency: true,
            includeModelEfficiencies: true,
          },
          deps,
        );

        const proA = periodA.modelEfficiencies?.find(
          (e) => e.provider === "antigravity" && e.model === "gemini-2.5-pro",
        );
        const proB = periodB.modelEfficiencies?.find(
          (e) => e.provider === "antigravity" && e.model === "gemini-2.5-pro",
        );
        // Sorted shortest pool first (gemini-5h 300m before gemini-weekly 10080m).
        assert.strictEqual(proA?.primary.windowId, "gemini-5h");
        assert.strictEqual(proA?.otherWindows[0]?.windowId, "gemini-weekly");
        assert.deepStrictEqual(proA?.primary.tokenEfficiency, {
          kind: "estimate",
          tokensPerPercent: 900_000,
          tokens: 1_800_000,
          percentUsed: 2,
          pureIntervals: 1,
          totalIntervals: 2,
        });
        assert.deepStrictEqual(proB?.primary.tokenEfficiency, {
          kind: "estimate",
          tokensPerPercent: 500_000,
          tokens: 1_000_000,
          percentUsed: 2,
          pureIntervals: 1,
          totalIntervals: 1,
        });

        const modelPeriodComparison = compareQuotaTokenEfficiency(
          proA?.primary.tokenEfficiency,
          proB?.primary.tokenEfficiency,
        );
        assert.deepStrictEqual(modelPeriodComparison, {
          kind: "comparison",
          currentTokensPerPercent: 900_000,
          previousTokensPerPercent: 500_000,
          absoluteChange: 400_000,
          percentChange: 80,
          direction: "up",
          partial: false,
        });

        const flashA = periodA.modelEfficiencies?.find(
          (e) => e.provider === "antigravity" && e.model === "gemini-2.5-flash",
        );
        assert.deepStrictEqual(flashA?.primary.tokenEfficiency, {
          kind: "unavailable",
          reason: "mixed_usage",
        });

        const ocGo = periodB.modelEfficiencies?.find(
          (e) => e.provider === "opencode" && e.model === "opencode-go/glm-5",
        );
        assert.strictEqual(ocGo?.primary.windowId, "go_5h");
        assert.deepStrictEqual(ocGo?.primary.tokenEfficiency, {
          kind: "estimate",
          tokensPerPercent: 400_000,
          tokens: 800_000,
          percentUsed: 2,
          pureIntervals: 1,
          totalIntervals: 1,
        });

        const ocByok = periodB.modelEfficiencies?.find(
          (e) => e.provider === "opencode" && e.model === "anthropic/claude-sonnet-4-6",
        );
        assert.deepStrictEqual(ocByok?.primary.tokenEfficiency, {
          kind: "unavailable",
          reason: "no_quota_pool",
        });

        const piModel = periodB.modelEfficiencies?.find(
          (e) => e.provider === "pi" && e.model === "claude-sonnet-4-6",
        );
        assert.deepStrictEqual(piModel?.primary.tokenEfficiency, {
          kind: "unavailable",
          reason: "no_quota_pool",
        });
      }),
  );

  it.effect(
    "produces consistent quota efficiency attribution across repeated 500-event reads",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-quota-eff-bench-")),
        );
        yield* removeHomeOnExit(home);
        yield* TestClock.setTime(Date.parse("2026-12-10T10:00:00Z"));
        const dir = NodePath.join(home, "codex-bench", "sessions", "2026", "12", "10");
        yield* Effect.promise(() => NodeFSP.mkdir(dir, { recursive: true }));

        const lines: string[] = [];
        const baseMs = Date.parse("2026-12-10T06:00:00Z");
        for (let i = 0; i < 500; i++) {
          lines.push(
            writeCodexLine({
              timestamp: DateTime.formatIso(DateTime.makeUnsafe(baseMs + i * 20_000)),
              model: "gpt-5.3-codex",
              turnId: `bench-${i}`,
              totalTokens: 10_000,
            }),
          );
        }
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "bench.jsonl"), lines.join(""), "utf8"),
        );

        const codexId = ProviderInstanceId.make("codex-bench");
        const settings: Partial<ServerSettingsContract> = {
          providerInstances: {
            [codexId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [
                {
                  name: "CODEX_HOME",
                  value: NodePath.join(home, "codex-bench"),
                  sensitive: false,
                },
              ],
            },
          },
        };

        const layer = buildAttributionLayer({ home, prefix: "state", settings });
        const context = yield* Layer.build(layer);
        const usage = yield* UsageService.make.pipe(Effect.provideContext(context));
        const usageQuotaHistory = Context.get(
          context,
          UsageQuotaHistoryService.UsageQuotaHistoryService,
        );
        const serverSettings = Context.get(context, ServerSettings.ServerSettingsService);

        const benchProvider = makeProvider({
          instanceId: "codex-bench",
          driver: "codex",
          checkedAt: "2026-12-10T09:55:00Z",
          email: "bench@example.com",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5h",
              usedPercent: 25,
              resetsAt: "2026-12-10T11:00:00Z",
              windowDurationMins: 300,
            },
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 50,
              resetsAt: "2026-12-10T11:00:00Z",
              windowDurationMins: 10_080,
            },
          ],
        });

        // Warm cache once, then repeat 25 consecutive invocations for stability across 500 events.
        const warmup = yield* readUsageQuotaHistoryWithEfficiency(
          { includeTokenEfficiency: true },
          {
            usageQuotaHistory,
            usage,
            providerRegistry: { getProviders: Effect.succeed([benchProvider]) },
            usageLimitSources: { current: Effect.succeed([]) },
            serverSettings,
          },
        );
        assert.deepStrictEqual(warmup.windowEfficiencies?.[0]?.tokenEfficiency, {
          kind: "estimate",
          tokensPerPercent: 200_000,
          tokens: 5_000_000,
          percentUsed: 25,
          windowStart: "2026-12-10T06:00:00.000Z",
          windowEnd: "2026-12-10T10:00:00.000Z",
        });

        for (let i = 0; i < 25; i++) {
          const next = yield* readUsageQuotaHistoryWithEfficiency(
            { includeTokenEfficiency: true },
            {
              usageQuotaHistory,
              usage,
              providerRegistry: { getProviders: Effect.succeed([benchProvider]) },
              usageLimitSources: { current: Effect.succeed([]) },
              serverSettings,
            },
          );
          assert.deepStrictEqual(next.windowEfficiencies, warmup.windowEfficiencies);
        }
      }),
  );
});

describe("quotaEfficiencyAttribution pricing", () => {
  it.effect(
    "prices attributed records from usage price overrides and marks unpriced models unknown",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-quota-cost-")),
        );
        yield* removeHomeOnExit(home);
        yield* TestClock.setTime(Date.parse("2026-12-10T10:00:00Z"));
        const sessions = NodePath.join(home, "codex-priced", "sessions", "2026", "12", "10");
        yield* Effect.promise(() => NodeFSP.mkdir(sessions, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(sessions, "rollout-cost.jsonl"),
            writeCodexLine({
              timestamp: "2026-12-10T08:00:00Z",
              model: "gpt-5.3-codex",
              turnId: "priced",
              totalTokens: 1_000_000,
            }) +
              writeCodexLine({
                timestamp: "2026-12-10T08:30:00Z",
                model: "custom-unpriced-codex",
                turnId: "unpriced",
                totalTokens: 3_000_000,
              }),
            "utf8",
          ),
        );

        const codexId = ProviderInstanceId.make("codex-priced");
        const settings: Partial<ServerSettingsContract> = {
          providerInstances: {
            [codexId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [
                {
                  name: "CODEX_HOME",
                  value: NodePath.join(home, "codex-priced"),
                  sensitive: false,
                },
              ],
            },
          },
          usagePriceOverrides: {
            "gpt-5.3-codex": {
              inputCostPerMillionTokens: 2,
              outputCostPerMillionTokens: 10,
            },
          },
        };

        const layer = buildAttributionLayer({ home, prefix: "state", settings });
        const context = yield* Layer.build(layer);
        const usage = yield* UsageService.make.pipe(Effect.provideContext(context));

        const result = yield* usage.queryTokenAttribution({
          minWindowStartMs: Date.parse("2026-12-10T05:00:00Z"),
          maxWindowEndMs: Date.parse("2026-12-10T11:00:00Z"),
        });

        // 700k input at $2/M plus 300k output at $10/M.
        const priced = result.records.find((record) => record.model === "gpt-5.3-codex");
        assert.closeTo(priced?.costUsd ?? -1, 4.4, 1e-12);
        assert.isUndefined(priced?.costUnknown);

        const unpriced = result.records.find((record) => record.model === "custom-unpriced-codex");
        assert.isTrue(unpriced?.costUnknown === true);
        assert.isUndefined(unpriced?.costUsd);
      }),
  );
});

describe("readThreadSpend instanceOwnedOnly regression gate", () => {
  const makeImportRecordJson = (input: {
    readonly provider: "codex" | "claude";
    readonly timestampMs: number;
    readonly model: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
  }) =>
    JSON.stringify({
      provider: input.provider,
      timestampMs: input.timestampMs,
      model: input.model,
      sessionId: "",
      totals: {
        uncachedInputTokens: input.inputTokens,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: input.outputTokens,
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: null,
    });

  const wrapCountingSql = (rawSql: SqlClient.SqlClient, executedSql: string[]) =>
    new Proxy(rawSql, {
      apply(target, thisArg, argArray) {
        const first = argArray[0];
        if (Array.isArray(first)) {
          executedSql.push(first.join("?"));
        }
        return Reflect.apply(target, thisArg, argArray);
      },
    });

  const countPayloadSelects = (queries: readonly string[]) =>
    queries.filter((q) =>
      /SELECT\s+source\s*,\s*upstream\s*,\s*record\s+FROM\s+usage_imports/i.test(q),
    ).length;

  const percentile = (values: readonly number[], p: number) => {
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
    return sorted[idx] ?? 0;
  };

  it.effect(
    "matches full-attribution oracle across all four periods, delegates, shared meters, overlap, timezones, moving bounds, denied access and malformed imports",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-spend-oracle-")),
        );
        yield* removeHomeOnExit(home);
        const fixedNow = Date.parse("2026-12-10T10:00:00.000Z");
        yield* TestClock.setTime(fixedNow);

        const codexSessions = NodePath.join(home, "codex-oracle", "sessions", "2026", "12", "10");
        yield* Effect.promise(() => NodeFSP.mkdir(codexSessions, { recursive: true }));

        // Codex takes the first session_meta in each rollout, even if later lines carry other IDs.
        const nativeContents =
          writeCodexLine({
            timestamp: "2026-12-09T18:00:00.000Z",
            model: "gpt-5.3-codex",
            turnId: "thread-tz-boundary",
            totalTokens: 2_000_000,
            sessionId: "main-session",
          }) +
          writeCodexLine({
            timestamp: "2026-12-10T08:00:00.000Z",
            model: "gpt-5.3-codex",
            turnId: "thread-main-1",
            totalTokens: 6_000_000,
            sessionId: "main-session",
          });
        const otherContents = writeCodexLine({
          timestamp: "2026-12-10T08:20:00.000Z",
          model: "gpt-5.3-codex",
          turnId: "other-session-denom",
          totalTokens: 4_000_000,
          sessionId: "other-native-session",
        });
        const delegateContents =
          writeCodexLine({
            timestamp: "2026-12-10T08:30:00.000Z",
            model: "gpt-5.3-codex",
            turnId: "delegate-inside",
            totalTokens: 2_000_000,
            sessionId: "delegate-session",
          }) +
          writeCodexLine({
            timestamp: "2026-12-10T09:10:00.000Z",
            model: "gpt-5.3-codex",
            turnId: "delegate-after-complete",
            totalTokens: 5_000_000,
            sessionId: "delegate-session",
          });
        const transcriptPath = NodePath.join(codexSessions, "rollout-oracle.jsonl");
        yield* Effect.promise(() =>
          Promise.all([
            NodeFSP.writeFile(transcriptPath, nativeContents),
            NodeFSP.writeFile(NodePath.join(codexSessions, "rollout-peer.jsonl"), otherContents),
            NodeFSP.writeFile(
              NodePath.join(codexSessions, "rollout-delegate.jsonl"),
              delegateContents,
            ),
          ]),
        );

        const codexId = ProviderInstanceId.make("codex-oracle");
        const settings: Partial<ServerSettingsContract> = {
          usageHistoryRetentionDays: 30,
          providerInstances: {
            [codexId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [
                {
                  name: "CODEX_HOME",
                  value: NodePath.join(home, "codex-oracle"),
                  sensitive: false,
                },
              ],
            },
          },
        };

        const layer = buildAttributionLayer({ home, prefix: "state", settings });
        const context = yield* Layer.build(layer);
        const rawSql = Context.get(context, SqlClient.SqlClient);
        const executedSql: string[] = [];
        const spySql = wrapCountingSql(rawSql, executedSql);
        const usage = yield* UsageService.make.pipe(
          Effect.provideService(SqlClient.SqlClient, spySql),
          Effect.provideContext(context),
        );
        const oracleUsage: typeof usage = {
          ...usage,
          queryTokenAttribution: (input) =>
            usage.queryTokenAttribution({ ...input, instanceOwnedOnly: false }),
        };
        const usageQuotaHistory = Context.get(
          context,
          UsageQuotaHistoryService.UsageQuotaHistoryService,
        );
        const serverSettings = Context.get(context, ServerSettings.ServerSettingsService);

        // Seed both monthly and weekly windows on the same subscription (monthly must win).
        const snapStart = makeProvider({
          instanceId: "codex-oracle",
          driver: "codex",
          checkedAt: "2026-12-09T17:00:00.000Z",
          email: "oracle@example.com",
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 10,
              resetsAt: "2026-12-15T12:00:00.000Z",
              windowDurationMins: 10_080,
            },
            {
              id: "monthly",
              kind: "monthly",
              label: "Monthly",
              usedPercent: 20,
              resetsAt: "2027-01-01T00:00:00.000Z",
              windowDurationMins: 43_200,
            },
          ],
        });
        const snapMid = makeProvider({
          ...snapStart,
          checkedAt: "2026-12-10T07:00:00.000Z",
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 14,
              resetsAt: "2026-12-15T12:00:00.000Z",
              windowDurationMins: 10_080,
            },
            {
              id: "monthly",
              kind: "monthly",
              label: "Monthly",
              usedPercent: 24,
              resetsAt: "2027-01-01T00:00:00.000Z",
              windowDurationMins: 43_200,
            },
          ],
        });
        const snapEnd = makeProvider({
          ...snapStart,
          checkedAt: "2026-12-10T09:50:00.000Z",
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 30,
              resetsAt: "2026-12-15T12:00:00.000Z",
              windowDurationMins: 10_080,
            },
            {
              id: "monthly",
              kind: "monthly",
              label: "Monthly",
              usedPercent: 40,
              resetsAt: "2027-01-01T00:00:00.000Z",
              windowDurationMins: 43_200,
            },
          ],
        });
        for (const snap of [snapStart, snapMid, snapEnd]) {
          yield* usageQuotaHistory.recordProviderSnapshot(snap, {
            nowMs: Date.parse(snap.checkedAt),
          });
        }

        const threadId = ThreadId.make("spend-oracle-main");
        const childThreadId = ThreadId.make("spend-oracle-child");
        const started = "2026-12-09T17:30:00.000Z";
        yield* rawSql`INSERT INTO orchestration_v2_projection_threads
            (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
            VALUES (${threadId},'project','main','codex','auto','default',${started},${started},'{}')`;
        yield* rawSql`INSERT INTO orchestration_v2_projection_provider_threads
            (provider_thread_id,thread_id,provider_instance_id,provider,status,updated_at,payload_json)
            VALUES ('pt-main',${threadId},${codexId},'codex','ready',${started},'{"nativeThreadRef":{"nativeId":"main-session"}}')`;
        yield* rawSql`INSERT INTO orchestration_v2_projection_provider_threads
            (provider_thread_id,thread_id,provider_instance_id,provider,status,updated_at,payload_json)
            VALUES ('pt-child',${childThreadId},${codexId},'codex','ready',${started},'{"nativeThreadRef":{"nativeId":"delegate-session"}}')`;
        yield* rawSql`INSERT INTO orchestration_v2_projection_subagents
            (subagent_id,thread_id,parent_node_id,provider,provider_instance_id,child_thread_id,origin,status,started_at,completed_at,updated_at,payload_json)
            VALUES ('sub-1',${threadId},'node-1','codex',${codexId},${childThreadId},'subagent','completed','2026-12-10T08:15:00.000Z','2026-12-10T08:45:00.000Z','2026-12-10T08:45:00.000Z','{}')`;

        const liveProvider = { ...snapEnd, auth: { ...snapEnd.auth, label: "Pro" } };
        const readPair = (timeZone: string) =>
          Effect.gen(function* () {
            executedSql.length = 0;
            const specialized = yield* readThreadSpend(
              { threadId, timeZone },
              {
                sql: rawSql,
                usageQuotaHistory,
                usage,
                serverSettings,
                providerRegistry: { getProviders: Effect.succeed([liveProvider]) },
                usageLimitSources: { current: Effect.succeed([]) },
              },
            );
            const specializedPayloadSelects = countPayloadSelects(executedSql);
            const oracle = yield* readThreadSpend(
              { threadId, timeZone },
              {
                sql: rawSql,
                usageQuotaHistory,
                usage: oracleUsage,
                serverSettings,
                providerRegistry: { getProviders: Effect.succeed([liveProvider]) },
                usageLimitSources: { current: Effect.succeed([]) },
              },
            );
            return { specialized, oracle, specializedPayloadSelects };
          });

        // 1. Empty imports, monthly/weekly overlap, shared native denominator, delegate, UTC vs Asia/Jakarta.
        const utcEmpty = yield* readPair("UTC");
        assert.strictEqual(utcEmpty.specializedPayloadSelects, 0);
        assert.deepStrictEqual(utcEmpty.specialized, utcEmpty.oracle);
        assert.strictEqual(utcEmpty.specialized.total.shares.length, 1);
        assert.strictEqual(utcEmpty.specialized.total.shares[0]?.window, "monthly");
        // First 4 points are all ours; only 6M main + 2M delegated of 17M count in the next 16.
        assert.closeTo(utcEmpty.specialized.total.shares[0]!.percent, 4 + (16 * 8) / 17, 1e-8);
        assert.isFalse(utcEmpty.specialized.total.partial);

        const jktEmpty = yield* readPair("Asia/Jakarta");
        assert.strictEqual(jktEmpty.specializedPayloadSelects, 0);
        assert.deepStrictEqual(jktEmpty.specialized, jktEmpty.oracle);
        // 2026-12-09T18:00Z is 2026-12-10 01:00+07 (today in Asia/Jakarta, yesterday in UTC).
        assert.isAbove(
          jktEmpty.specialized.today.shares[0]!.percent,
          utcEmpty.specialized.today.shares[0]!.percent,
        );

        // 2. Seed matching and unmatched OMP + 9Router duplicates; output must stay identical.
        const dupTs = Date.parse("2026-12-10T08:00:00.000Z");
        const matchedJson = makeImportRecordJson({
          provider: "codex",
          timestampMs: dupTs,
          model: "gpt-5.3-codex",
          inputTokens: 4_200_000,
          outputTokens: 1_800_000,
        });
        const unmatchedJson = makeImportRecordJson({
          provider: "codex",
          timestampMs: Date.parse("2026-12-10T08:55:00.000Z"),
          model: "gpt-5.3-codex",
          inputTokens: 900_000,
          outputTokens: 300_000,
        });
        yield* rawSql`INSERT INTO usage_imports VALUES('omp','dup-1','fp','codex',${dupTs},6000000,${matchedJson})`;
        yield* rawSql`INSERT INTO usage_imports VALUES('9router','dup-2','fp','codex',${dupTs},6000000,${matchedJson})`;
        yield* rawSql`INSERT INTO usage_imports VALUES('omp','unmatched-1','fp','codex',${Date.parse("2026-12-10T08:55:00.000Z")},1200000,${unmatchedJson})`;
        yield* rawSql`INSERT INTO usage_imports VALUES('9router','unmatched-2','fp','codex',${Date.parse("2026-12-10T08:55:00.000Z")},1200000,${unmatchedJson})`;

        yield* TestClock.setTime(fixedNow + 1_000);
        const withImports = yield* readPair("UTC");
        assert.strictEqual(withImports.specializedPayloadSelects, 0);
        assert.deepStrictEqual(withImports.specialized, withImports.oracle);
        assert.deepStrictEqual(withImports.specialized, utcEmpty.specialized);

        // 3. Two successive moving end times (nowMs advances by 10s, defeating cached.until >= until).
        yield* TestClock.setTime(fixedNow + 10_000);
        const moved1 = yield* readPair("UTC");
        assert.strictEqual(moved1.specializedPayloadSelects, 0);
        assert.deepStrictEqual(moved1.specialized, moved1.oracle);
        yield* TestClock.setTime(fixedNow + 20_000);
        const moved2 = yield* readPair("UTC");
        assert.strictEqual(moved2.specializedPayloadSelects, 0);
        assert.deepStrictEqual(moved2.specialized, moved2.oracle);

        const timestamp = "2026-12-10T09:45:00.000Z";
        const malformed = [
          { type: "turn_context", timestamp, payload: { model: "gpt-5.3-codex" } },
          {
            type: "event_msg",
            timestamp,
            payload: { type: "token_count", info: { last_token_usage: { input_tokens: "bad" } } },
          },
        ];
        yield* Effect.promise(() =>
          NodeFSP.appendFile(
            transcriptPath,
            malformed.map((event) => JSON.stringify(event) + "\n").join(""),
          ),
        );
        yield* TestClock.setTime(fixedNow + 60_000);
        const partialPair = yield* readPair("UTC");
        assert.strictEqual(partialPair.specializedPayloadSelects, 0);
        assert.deepStrictEqual(partialPair.specialized, partialPair.oracle);
        assert.isTrue(partialPair.specialized.total.partial);

        // 5. Malformed imported payload must not break native readThreadSpend, while full oracle fails.
        yield* rawSql`INSERT INTO usage_imports VALUES('omp','corrupt-1','fp','codex',${Date.parse("2026-12-10T09:00:00.000Z")},100,'{corrupt-json')`;
        yield* TestClock.setTime(fixedNow + 61_000);
        executedSql.length = 0;
        const spendWithCorruptImport = yield* readThreadSpend(
          { threadId, timeZone: "UTC" },
          {
            sql: rawSql,
            usageQuotaHistory,
            usage,
            serverSettings,
            providerRegistry: { getProviders: Effect.succeed([liveProvider]) },
            usageLimitSources: { current: Effect.succeed([]) },
          },
        );
        assert.strictEqual(countPayloadSelects(executedSql), 0);
        assert.deepStrictEqual(spendWithCorruptImport, partialPair.specialized);
        const oracleWithCorruptImport = yield* readThreadSpend(
          { threadId, timeZone: "UTC" },
          {
            sql: rawSql,
            usageQuotaHistory,
            usage: oracleUsage,
            serverSettings,
            providerRegistry: { getProviders: Effect.succeed([liveProvider]) },
            usageLimitSources: { current: Effect.succeed([]) },
          },
        ).pipe(Effect.flip);
        assert.instanceOf(oracleWithCorruptImport, UsageReadError);

        // 6. Denied access returns empty shares on both.
        yield* rawSql`DELETE FROM usage_imports WHERE source_id = 'corrupt-1'`;
        yield* serverSettings.updateSettings({
          providerInstances: {
            [codexId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "denied",
              environment: [
                {
                  name: "CODEX_HOME",
                  value: NodePath.join(home, "codex-oracle"),
                  sensitive: false,
                },
              ],
            },
          },
        });
        const deniedPair = yield* readPair("UTC");
        assert.deepStrictEqual(deniedPair.specialized, deniedPair.oracle);
        assert.isEmpty(deniedPair.specialized.total.shares);
      }),
  );

  it.effect(
    "yields real heartbeat ticks during a large cached native attribution scan without global clock mutation",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-spend-heartbeat-")),
        );
        yield* removeHomeOnExit(home);
        const baseNow = Date.parse("2026-12-10T10:00:00.000Z");
        yield* TestClock.setTime(baseNow);

        const codexSessions = NodePath.join(home, "codex-hb", "sessions", "2026", "12", "10");
        yield* Effect.promise(() => NodeFSP.mkdir(codexSessions, { recursive: true }));

        // 8,000 native turns so a cached scan crosses multiple real 4 ms yield slices.
        const nativeLines: string[] = [];
        for (let i = 0; i < 8_000; i++) {
          const ts = DateTime.formatIso(
            DateTime.makeUnsafe(Date.parse("2026-12-10T07:00:00.000Z") + i * 1_000),
          );
          nativeLines.push(
            writeCodexLine({
              timestamp: ts,
              model: "gpt-5.3-codex",
              turnId: `hb-turn-${i}`,
              totalTokens: 1_000,
              sessionId: i % 2 === 0 ? "hb-thread" : "hb-other",
            }),
          );
        }
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(codexSessions, "rollout-hb.jsonl"),
            nativeLines.join(""),
            "utf8",
          ),
        );

        const codexId = ProviderInstanceId.make("codex-hb");
        const settings: Partial<ServerSettingsContract> = {
          usageHistoryRetentionDays: "unlimited",
          providerInstances: {
            [codexId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [
                {
                  name: "CODEX_HOME",
                  value: NodePath.join(home, "codex-hb"),
                  sensitive: false,
                },
              ],
            },
          },
        };

        const layer = buildAttributionLayer({ home, prefix: "state", settings });
        const context = yield* Layer.build(layer);
        const baseSettings = Context.get(context, ServerSettings.ServerSettingsService);
        let inScan = false;
        let getSettingsCalls = 0;
        const trackedSettings: typeof baseSettings = {
          ...baseSettings,
          getSettings: baseSettings.getSettings.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                getSettingsCalls += 1;
                inScan = getSettingsCalls === 1;
              }),
            ),
          ),
        };
        const usage = yield* UsageService.make.pipe(
          Effect.provideService(ServerSettings.ServerSettingsService, trackedSettings),
          Effect.provideContext(context),
        );

        // Warm scan cache first so the measured attribution scan performs zero disk I/O.
        const warm = yield* usage.queryTokenAttribution({
          minWindowStartMs: Date.parse("2026-12-10T06:55:00.000Z"),
          maxWindowEndMs: baseNow + 1,
          providers: ["codex"],
          instanceOwnedOnly: true,
        });
        assert.strictEqual(warm.records.length, 8_000);

        getSettingsCalls = 0;
        inScan = false;
        let heartbeatTicks = 0;
        let running = true;
        const heartbeatFiber = yield* Effect.forkChild(
          Effect.whileLoop({
            while: () => running,
            body: () =>
              Effect.sync(() => {
                if (inScan) heartbeatTicks += 1;
              }).pipe(Effect.andThen(Effect.yieldNow)),
            step: () => undefined,
          }),
        );
        const scanned = yield* Effect.ensuring(
          usage.queryTokenAttribution({
            minWindowStartMs: Date.parse("2026-12-10T06:55:00.000Z"),
            maxWindowEndMs: baseNow + 1,
            providers: ["codex"],
            maxStaleMs: 60_000,
            instanceOwnedOnly: true,
          }),
          Effect.sync(() => {
            inScan = false;
            running = false;
          }),
        );
        yield* Fiber.join(heartbeatFiber);
        assert.strictEqual(scanned.records.length, 8_000);
        assert.isAbove(heartbeatTicks, 0);
      }),
  );

  it.effect(
    "preserves parity, non-empty spend and zero payload reads across paired alternating 0 vs 5,000 imports",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-spend-bench-")),
        );
        yield* removeHomeOnExit(home);
        const baseNow = Date.parse("2026-12-10T10:00:00.000Z");
        yield* TestClock.setTime(baseNow);

        const codexSessions = NodePath.join(home, "codex-bench", "sessions", "2026", "12", "10");
        yield* Effect.promise(() => NodeFSP.mkdir(codexSessions, { recursive: true }));

        const nativeLines: string[] = [];
        for (let i = 0; i < 200; i++) {
          const ts = DateTime.formatIso(
            DateTime.makeUnsafe(Date.parse("2026-12-10T07:00:00.000Z") + i * 30_000),
          );
          nativeLines.push(
            writeCodexLine({
              timestamp: ts,
              model: "gpt-5.3-codex",
              turnId: `bench-turn-${i}`,
              totalTokens: 10_000,
              sessionId: i % 2 === 0 ? "bench-thread" : "bench-other",
            }),
          );
        }
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(codexSessions, "rollout-bench.jsonl"),
            nativeLines.join(""),
            "utf8",
          ),
        );

        const codexId = ProviderInstanceId.make("codex-bench");
        const settings: Partial<ServerSettingsContract> = {
          usageHistoryRetentionDays: 30,
          providerInstances: {
            [codexId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
              environment: [
                {
                  name: "CODEX_HOME",
                  value: NodePath.join(home, "codex-bench"),
                  sensitive: false,
                },
              ],
            },
          },
        };

        const layer = buildAttributionLayer({ home, prefix: "state", settings });
        const context = yield* Layer.build(layer);
        const rawSql = Context.get(context, SqlClient.SqlClient);
        const usageQuotaHistory = Context.get(
          context,
          UsageQuotaHistoryService.UsageQuotaHistoryService,
        );
        const serverSettings = Context.get(context, ServerSettings.ServerSettingsService);

        const snapStart = makeProvider({
          instanceId: "codex-bench",
          driver: "codex",
          checkedAt: "2026-12-10T06:55:00.000Z",
          email: "bench@example.com",
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 10,
              resetsAt: "2026-12-15T12:00:00.000Z",
              windowDurationMins: 10_080,
            },
          ],
        });
        const snapEnd = makeProvider({
          ...snapStart,
          checkedAt: "2026-12-10T09:50:00.000Z",
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 30,
              resetsAt: "2026-12-15T12:00:00.000Z",
              windowDurationMins: 10_080,
            },
          ],
        });
        for (const snap of [snapStart, snapEnd]) {
          yield* usageQuotaHistory.recordProviderSnapshot(snap, {
            nowMs: Date.parse(snap.checkedAt),
          });
        }

        const threadId = ThreadId.make("spend-bench-thread");
        const started = "2026-12-10T06:55:00.000Z";
        yield* rawSql`INSERT INTO orchestration_v2_projection_threads
            (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
            VALUES (${threadId},'project','bench','codex','auto','default',${started},${started},'{}')`;
        yield* rawSql`INSERT INTO orchestration_v2_projection_provider_threads
            (provider_thread_id,thread_id,provider_instance_id,provider,status,updated_at,payload_json)
            VALUES ('pt-bench',${threadId},${codexId},'codex','ready',${started},'{"nativeThreadRef":{"nativeId":"bench-thread"}}')`;

        const liveProvider = { ...snapEnd, auth: { ...snapEnd.auth, label: "Pro" } };
        const recordTiming = HostProcess.Environment.defaultValue()["T3_SPEND_BENCH"] === "1";
        const timer = yield* TestClock.withLive(Clock.clockWith(Effect.succeed));
        const batchSizes = recordTiming ? ([17, 17, 16] as const) : ([2, 2, 2] as const);

        const runPairedBatches = (importCount: number) =>
          Effect.gen(function* () {
            // Fresh spySql + UsageService isolates importReadCache across 0 vs 5,000 runs at identical timestamps.
            const executedSql: string[] = [];
            const spySql = wrapCountingSql(rawSql, executedSql);
            const usage = yield* UsageService.make.pipe(
              Effect.provideService(SqlClient.SqlClient, spySql),
              Effect.provideContext(context),
            );
            const oracleUsage: typeof usage = {
              ...usage,
              queryTokenAttribution: (input) =>
                usage.queryTokenAttribution({ ...input, instanceOwnedOnly: false }),
            };
            const readWith = (svc: typeof usage) =>
              readThreadSpend(
                { threadId, timeZone: "UTC" },
                {
                  sql: rawSql,
                  usageQuotaHistory,
                  usage: svc,
                  serverSettings,
                  providerRegistry: { getProviders: Effect.succeed([liveProvider]) },
                  usageLimitSources: { current: Effect.succeed([]) },
                },
              );

            // Warm scan cache once before paired samples.
            yield* TestClock.setTime(baseNow);
            const baseline = yield* readWith(usage);
            assert.isAbove(baseline.total.shares.length, 0);

            const batches: Array<{
              readonly batch: number;
              readonly pairs: number;
              readonly specializedP50Ms: number;
              readonly specializedP95Ms: number;
              readonly oracleP50Ms: number;
              readonly oracleP95Ms: number;
              readonly specializedPayloadSelects: number;
              readonly oraclePayloadSelects: number;
            }> = [];

            let pairIndex = 0;
            for (let b = 0; b < batchSizes.length; b++) {
              const specDurations: number[] = [];
              const oracleDurations: number[] = [];
              let specPayloadSelects = 0;
              let oraclePayloadSelects = 0;
              for (let s = 0; s < batchSizes[b]!; s++) {
                const instant = baseNow + (pairIndex + 1) * 1_000;
                yield* TestClock.setTime(instant);
                const measure = (service: typeof usage) =>
                  Effect.gen(function* () {
                    executedSql.length = 0;
                    const start = recordTiming ? timer.currentTimeNanosUnsafe() : 0n;
                    const res = yield* readWith(service);
                    const dt = recordTiming
                      ? Number(timer.currentTimeNanosUnsafe() - start) / 1e6
                      : 0;
                    return { res, dt, selects: countPayloadSelects(executedSql) };
                  });
                const first = yield* measure(pairIndex % 2 === 0 ? usage : oracleUsage);
                const second = yield* measure(pairIndex % 2 === 0 ? oracleUsage : usage);
                const [specOut, oracleOut] =
                  pairIndex % 2 === 0 ? [first, second] : [second, first];
                assert.deepStrictEqual(specOut.res, oracleOut.res);
                assert.deepStrictEqual(specOut.res, baseline);
                assert.isAbove(specOut.res.total.shares.length, 0);
                assert.strictEqual(specOut.selects, 0);
                if (importCount > 0) {
                  assert.isAtLeast(oracleOut.selects, 1);
                }
                specDurations.push(specOut.dt);
                oracleDurations.push(oracleOut.dt);
                specPayloadSelects += specOut.selects;
                oraclePayloadSelects += oracleOut.selects;
                pairIndex += 1;
              }
              batches.push({
                batch: b + 1,
                pairs: batchSizes[b]!,
                specializedP50Ms: percentile(specDurations, 0.5),
                specializedP95Ms: percentile(specDurations, 0.95),
                oracleP50Ms: percentile(oracleDurations, 0.5),
                oracleP95Ms: percentile(oracleDurations, 0.95),
                specializedPayloadSelects: specPayloadSelects,
                oraclePayloadSelects: oraclePayloadSelects,
              });
            }
            return { baseline, batches };
          });

        const zeroRun = yield* runPairedBatches(0);

        // Insert 5,000 deterministic imported records in range, then replay identical timestamps.
        yield* rawSql.withTransaction(
          Effect.gen(function* () {
            for (let i = 0; i < 5_000; i++) {
              const source = i % 2 === 0 ? "omp" : "9router";
              const ts = Date.parse("2026-12-10T07:05:00.000Z") + i * 1_500;
              const record = makeImportRecordJson({
                provider: "codex",
                timestampMs: ts,
                model: "gpt-5.3-codex",
                inputTokens: 700 + (i % 17),
                outputTokens: 300 + (i % 13),
              });
              yield* rawSql`INSERT INTO usage_imports VALUES(${source},${`imp-${i}`},'fp','codex',${ts},1000,${record})`;
            }
          }),
        );

        const fiveKRun = yield* runPairedBatches(5_000);
        assert.deepStrictEqual(fiveKRun.baseline, zeroRun.baseline);

        if (recordTiming) {
          const output = NodePath.join(process.cwd(), "tmp", "thread-spend-benchmark.json");
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.dirname(output), { recursive: true });
            await NodeFSP.writeFile(
              output,
              JSON.stringify({
                totalPairs: batchSizes.reduce((a, b) => a + b, 0),
                imports0: zeroRun.batches,
                imports5000: fiveKRun.batches,
              }),
            );
          });
        }
      }),
  );

  it.effect(
    "recovers mid-cycle refills, untouched 0% windows without resetsAt, and idle-tail closed cycles",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-quota-cycle-fixes-")),
        );
        yield* removeHomeOnExit(home);
        yield* TestClock.setTime(Date.parse("2026-12-29T01:00:00.000Z"));
        const codexDir = NodePath.join(home, "codex-cycle-fix");
        const codexSessionsDir = NodePath.join(codexDir, "sessions");
        yield* Effect.promise(() => NodeFSP.mkdir(codexSessionsDir, { recursive: true }));
        // Seed records:
        // 1) Previous 5h cycle [15:00Z, 17:15Z]: 10M tokens (zero tokens in idle tail [17:15Z, 20:00Z))
        // 2) Current 5h cycle [20:30Z, 00:50Z]: 20M tokens
        // 3) Current weekly refill [00:35Z, 00:50Z]: 20M tokens (same record as #2)
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(codexSessionsDir, "rollout.jsonl"),
            [
              writeCodexLine({
                timestamp: "2026-12-28T16:30:00.000Z",
                model: "gpt-5.3-codex",
                turnId: "t-prev",
                totalTokens: 10_000_000,
              }),
              writeCodexLine({
                timestamp: "2026-12-29T00:40:00.000Z",
                model: "gpt-5.3-codex",
                turnId: "t-curr",
                totalTokens: 20_000_000,
              }),
            ].join(""),
          ),
        );

        const codexId = ProviderInstanceId.make("codex-fix");
        const layer = UsageService.layer.pipe(
          Layer.provideMerge(
            buildAttributionLayer({
              prefix: "quota-cycle-fixes",
              home,
              settings: {
                providerInstances: {
                  [codexId]: {
                    driver: ProviderDriverKind.make("codex"),
                    enabled: true,
                    usageAccess: "allowed",
                    config: { homePath: codexDir },
                  },
                },
              },
            }),
          ),
        );
        const context = yield* Layer.build(layer);
        const usageQuotaHistory = Context.get(
          context,
          UsageQuotaHistoryService.UsageQuotaHistoryService,
        );
        const usage = Context.get(context, UsageService.UsageService);
        const serverSettings = Context.get(context, ServerSettings.ServerSettingsService);

        const makeSnap = (
          checkedAt: string,
          email: string,
          windows: ReadonlyArray<ServerProviderUsageWindow>,
        ) =>
          makeProvider({
            instanceId: "codex-fix",
            driver: "codex",
            checkedAt,
            email,
            windows,
          });

        // Earlier epoch on Dec 27 overlaps theoretical 7d weekly window [Dec 22 17:00Z, Dec 29 01:00Z)
        yield* usageQuotaHistory.recordProviderSnapshot(
          makeSnap("2026-12-27T10:00:00.000Z", "other@example.com", [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 40,
              resetsAt: "2026-12-29T17:00:00.000Z",
              windowDurationMins: 10_080,
            },
          ]),
          { nowMs: Date.parse("2026-12-27T10:00:00.000Z") },
        );

        // Switch to primary account on Dec 28 15:00Z:
        // - session starts cleanly at 0% at 15:00Z, reaches 5% at 17:15Z, then idle/asleep until reset 20:00Z
        // - weekly starts at 98%, refills mid-cycle to 0% at 00:30Z (same resetsAt), then climbs to 4% at 00:50Z
        // - untouched-5h has 0% and NO resetsAt
        yield* usageQuotaHistory.recordProviderSnapshot(
          makeSnap("2026-12-28T15:00:00.000Z", "main@example.com", [
            {
              id: "session",
              kind: "session",
              label: "Session",
              usedPercent: 0,
              resetsAt: "2026-12-28T20:00:00.000Z",
              windowDurationMins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 98,
              resetsAt: "2026-12-29T17:00:00.000Z",
              windowDurationMins: 10_080,
            },
            {
              id: "untouched-5h",
              kind: "session",
              label: "Untouched",
              usedPercent: 0,
              windowDurationMins: 300,
            },
          ]),
          { nowMs: Date.parse("2026-12-28T15:00:00.000Z") },
        );
        yield* usageQuotaHistory.recordProviderSnapshot(
          makeSnap("2026-12-28T17:15:00.000Z", "main@example.com", [
            {
              id: "session",
              kind: "session",
              label: "Session",
              usedPercent: 5,
              resetsAt: "2026-12-28T20:00:00.000Z",
              windowDurationMins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 98.5,
              resetsAt: "2026-12-29T17:00:00.000Z",
              windowDurationMins: 10_080,
            },
          ]),
          { nowMs: Date.parse("2026-12-28T17:15:00.000Z") },
        );
        // Mid-cycle refill of weekly to 0% at 00:30Z + new session cycle
        yield* usageQuotaHistory.recordProviderSnapshot(
          makeSnap("2026-12-29T00:30:00.000Z", "main@example.com", [
            {
              id: "session",
              kind: "session",
              label: "Session",
              usedPercent: 0,
              resetsAt: "2026-12-29T05:30:00.000Z",
              windowDurationMins: 300,
            },
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 0,
              resetsAt: "2026-12-29T17:00:00.000Z",
              windowDurationMins: 10_080,
            },
          ]),
          { nowMs: Date.parse("2026-12-29T00:30:00.000Z") },
        );
        const live = makeSnap("2026-12-29T00:50:00.000Z", "main@example.com", [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 10,
            resetsAt: "2026-12-29T05:30:00.000Z",
            windowDurationMins: 300,
          },
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 4,
            resetsAt: "2026-12-29T17:00:00.000Z",
            windowDurationMins: 10_080,
          },
          {
            id: "untouched-5h",
            kind: "session",
            label: "Untouched",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ]);
        yield* usageQuotaHistory.recordProviderSnapshot(live, {
          nowMs: Date.parse("2026-12-29T00:50:00.000Z"),
        });

        const result = yield* readUsageQuotaHistoryWithEfficiency(
          { includeTokenEfficiency: true, comparisonTimeZone: "UTC", includeSnapshots: false },
          {
            usageQuotaHistory,
            usage,
            providerRegistry: { getProviders: Effect.succeed([live]) },
            usageLimitSources: { current: Effect.succeed([]) },
            serverSettings,
          },
        );

        // 1) Untouched 0% window without resetsAt reports below_min_percent (NOT window_unknown).
        const untouched = result.windowEfficiencies?.find((w) => w.windowId === "untouched-5h");
        assert.deepStrictEqual(untouched?.tokenEfficiency, {
          kind: "unavailable",
          reason: "below_min_percent",
        });

        // 2) Weekly after mid-cycle 98.5% -> 0% -> 4% refill recovers clean efficiency (NOT account_mismatch).
        const weekly = result.windowEfficiencies?.find((w) => w.windowId === "weekly");
        assert.strictEqual(weekly?.tokenEfficiency.kind, "estimate");
        if (weekly?.tokenEfficiency.kind === "estimate") {
          assert.strictEqual(weekly.tokenEfficiency.tokens, 20_000_000);
          assert.strictEqual(weekly.tokenEfficiency.percentUsed, 4);
        }

        // 3) Daily comparison usage for weekly recovers 4pp delta after mid-cycle refill (NOT No data).
        const weeklyToday = result.comparisonUsage
          ?.filter((row) => row.windowId === "weekly" && row.period === "daily")
          .at(-1);
        assert.strictEqual(weeklyToday?.usedPercent, 4);
        assert.strictEqual(weeklyToday?.tokenEfficiency?.kind, "estimate");

        // 4) Session compares cleanly against idle-tail closed previous cycle (10M / 5% = 2M vs 20M / 10% = 2M).
        const session = result.windowEfficiencies?.find((w) => w.windowId === "session");
        assert.strictEqual(session?.tokenEfficiency.kind, "estimate");
        assert.strictEqual(session?.comparison?.kind, "comparison");
      }),
  );
});
