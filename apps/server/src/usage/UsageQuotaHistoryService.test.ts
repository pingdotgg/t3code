// oxlint-disable effecttsgo/node-builtin-import -- Persistence restart test uses a temporary on-disk SQLite database.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsContract } from "@t3tools/contracts/settings";
import { UsageQuotaHistory } from "@t3tools/contracts/usage";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageQuotaHistoryService from "./UsageQuotaHistoryService.ts";
import { readUsageQuotaHistoryWithEfficiency } from "./quotaEfficiencyAttribution.ts";
import { providerScopeTargetKey } from "./usageCachePurge.ts";

const decodeHistory = Schema.decodeEffect(UsageQuotaHistory);

function makeMemoryLayer(settings: Parameters<typeof ServerSettings.layerTest>[0] = {}) {
  const baseLayer = Layer.mergeAll(Sqlite.layerMemory, ServerSettings.layerTest(settings));
  return Layer.provideMerge(UsageQuotaHistoryService.layer, baseLayer);
}

function makeProviderSnapshot(input: {
  readonly instanceId?: string;
  readonly driver?: string;
  readonly checkedAt: string;
  readonly usedPercent: number;
  readonly resetsAt?: string;
  readonly windowId?: string;
  readonly windowDurationMins?: number;
  readonly email?: string;
  readonly workspaceId?: string;
  readonly credentialFingerprint?: string;
  readonly authStatus?: ServerProvider["auth"]["status"];
  readonly probeFailed?: boolean;
}): ServerProvider {
  const instanceId = ProviderInstanceId.make(input.instanceId ?? "claude-main");
  const driver = ProviderDriverKind.make(input.driver ?? "claudeAgent");
  return {
    instanceId,
    driver,
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: input.authStatus ?? "authenticated",
      ...(input.email !== undefined ? { email: input.email } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
    },
    checkedAt: input.checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: input.probeFailed
      ? {
          checkedAt: input.checkedAt,
          windows: [
            {
              id: input.windowId ?? "session",
              kind: "session",
              label: "5h Session",
              usedPercent: input.usedPercent,
              ...(input.resetsAt !== undefined ? { resetsAt: input.resetsAt } : {}),
              ...(input.windowDurationMins !== undefined
                ? { windowDurationMins: input.windowDurationMins }
                : {}),
            },
          ],
          unavailable: { reason: "probeFailed", message: "Upstream probe failed." },
          ...(input.credentialFingerprint !== undefined
            ? { credentialFingerprint: input.credentialFingerprint }
            : {}),
        }
      : {
          checkedAt: input.checkedAt,
          windows: [
            {
              id: input.windowId ?? "session",
              kind: "session",
              label: "5h Session",
              usedPercent: input.usedPercent,
              ...(input.resetsAt !== undefined ? { resetsAt: input.resetsAt } : {}),
              ...(input.windowDurationMins !== undefined
                ? { windowDurationMins: input.windowDurationMins }
                : {}),
            },
          ],
          ...(input.credentialFingerprint !== undefined
            ? { credentialFingerprint: input.credentialFingerprint }
            : {}),
        },
  };
}

describe("Migration 135_UsageQuotaSnapshots & UsageQuotaHistoryService", () => {
  it.effect(
    "bounds rolling, local calendar and reset-aligned observations to the active epoch",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-03-11T15:00:00Z"));
        const service = yield* UsageQuotaHistoryService.UsageQuotaHistoryService;
        const scopeTargetKey = providerScopeTargetKey("test");
        for (const [observedAt, usedPercent] of [
          ["2026-03-05T06:00:00Z", 10],
          ["2026-03-05T07:00:00Z", 90],
          ["2026-03-06T06:00:00Z", 30],
          ["2026-03-08T05:00:00Z", 42],
          ["2026-03-09T04:00:00Z", 42],
          ["2026-03-09T22:00:00Z", 47],
          ["2026-03-09T23:00:00Z", 45],
          ["2026-03-10T00:00:00Z", 48],
          ["2026-03-10T10:00:00Z", 50],
          ["2026-03-10T11:55:00Z", 52],
          ["2026-03-10T12:05:00Z", 1],
          ["2026-03-10T13:00:00Z", 4],
          ["2026-03-11T12:00:00Z", 9],
          ["2026-03-11T16:00:00Z", 15],
        ] as const) {
          yield* service.recordWindowSample({
            sourceKind: "provider",
            scopeTargetKey,
            driver: ProviderDriverKind.make("codex"),
            identity: {
              email: observedAt.startsWith("2026-03-05") ? "old@test.dev" : "new@test.dev",
            },
            observedAt,
            window: {
              kind: "weekly",
              id: "secondary",
              label: "Weekly",
              usedPercent,
              resetsAt:
                observedAt < "2026-03-10T12:00:00Z"
                  ? "2026-03-10T12:00:00Z"
                  : "2026-03-17T12:00:00Z",
            },
          });
        }
        const history = yield* service.getHistory({
          comparisonTimeZone: "America/New_York",
          includeSnapshots: false,
        });
        assert.deepStrictEqual(history.snapshots, []);
        assert.strictEqual(history.comparisonUsage?.length, 23);
        const daily = history.comparisonUsage?.filter((d) => d.period === "daily");
        assert.deepStrictEqual(
          daily?.map((d) => d.usedPercent),
          [null, null, null, 0, 6, 5, null],
        );
        const dst = daily?.[3];
        assert.strictEqual(dst?.startedAt, "2026-03-08T05:00:00.000Z");
        assert.strictEqual(dst?.endedAt, "2026-03-09T04:00:00.000Z");
        assert.isFalse(dst?.partial);
        assert.isTrue(daily?.[5]?.partial);
        const weeks = history.comparisonUsage?.filter((d) => d.period === "weekly");
        assert.deepStrictEqual(
          weeks?.map((w) => w.usedPercent),
          [22, 8],
        );
        assert.strictEqual(weeks?.[0]?.endedAt, "2026-03-10T12:00:00.000Z");
        assert.strictEqual(weeks?.[1]?.startedAt, weeks?.[0]?.endedAt);
        assert.strictEqual(weeks?.[1]?.endedAt, history.generatedAt);
        for (const period of ["5h", "12h"] as const) {
          const rows = history.comparisonUsage!.filter((row) => row.period === period);
          assert.strictEqual(rows.length, 7);
          assert.strictEqual(rows.at(-1)?.endedAt, history.generatedAt);
          assert.strictEqual(rows.at(-1)?.usedPercent, null);
          for (const [i, row] of rows.entries()) {
            assert.strictEqual(
              Date.parse(row.endedAt) - Date.parse(row.startedAt),
              (period === "5h" ? 5 : 12) * 3_600_000,
            );
            if (i > 0) assert.strictEqual(row.startedAt, rows[i - 1]?.endedAt);
          }
        }
        const fallback = yield* service.getHistory({ comparisonTimeZone: "Bad/Zone" });
        assert.strictEqual(
          fallback.comparisonUsage?.filter((d) => d.period === "daily").at(-1)?.startedAt,
          "2026-03-11T00:00:00.000Z",
        );
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "measures short-only yield without billing gaps, other instances or unobserved edges",
    () =>
      Effect.gen(function* () {
        const usageQuotaHistory = yield* UsageQuotaHistoryService.UsageQuotaHistoryService;
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        const id = ProviderInstanceId.make("short");
        const iso = (time: string) => `2026-03-11T${time}:00.000Z`;
        yield* TestClock.setTime(Date.parse(iso("12:00")));
        for (const [at, reset, usedPercent] of [
          ["00:00", "05:00", 0],
          ["04:58", "05:00", 90],
          ["05:02", "10:00", 0],
          ["09:58", "10:00", 90],
          ["10:02", "15:00", 0],
          ["11:58", "15:00", 0.5],
        ] as const) {
          yield* usageQuotaHistory.recordWindowSample({
            sourceKind: "provider",
            driver: ProviderDriverKind.make("codex"),
            scopeTargetKey: providerScopeTargetKey(id),
            observedAt: iso(at),
            window: {
              id: "short",
              kind: "session",
              label: "5h",
              windowDurationMins: 300,
              resetsAt: iso(reset),
              usedPercent,
            },
          });
        }
        const record = (time: string, instance = id) => ({
          instanceIds: [instance],
          provider: "codex" as const,
          sourceDir: "/short",
          timestampMs: Date.parse(iso(time)),
          model: "gpt-5.3-codex",
          tokens: 100,
        });
        const history = yield* readUsageQuotaHistoryWithEfficiency(
          {
            comparisonTimeZone: "UTC",
            includeSnapshots: false,
            includeTokenEfficiency: true,
          },
          {
            usageQuotaHistory,
            serverSettings,
            providerRegistry: {
              getProviders: Effect.succeed([
                makeProviderSnapshot({
                  instanceId: id,
                  driver: "codex",
                  windowId: "short",
                  usedPercent: 0.5,
                  checkedAt: iso("11:58"),
                  resetsAt: iso("15:00"),
                  windowDurationMins: 300,
                }),
              ]),
            },
            usageLimitSources: { current: Effect.succeed([]) },
            usage: {
              queryTokenAttribution: () =>
                Effect.succeed({
                  records: [
                    record("11:00"),
                    record("11:00", ProviderInstanceId.make("other")),
                    record("10:02"),
                    record("09:58"),
                    record("05:00"),
                    record("05:02"),
                    record("00:00"),
                  ],
                  sources: [
                    {
                      provider: "codex" as const,
                      instanceIds: [id],
                      dir: "/short",
                      status: "partial" as const,
                      refreshing: false,
                      scannedFiles: 1,
                      malformedRecords: [Date.parse(iso("05:00"))],
                    },
                  ],
                  dirsByInstanceId: new Map([[id, ["/short"]]]),
                }),
            },
          },
        );
        const rows = (yield* decodeHistory(history)).comparisonUsage!;
        assert.strictEqual(rows.length, 23);
        const latest = rows.filter((r) => r.period === "5h").at(-1);
        assert.deepStrictEqual(latest?.tokenEfficiency, {
          kind: "estimate",
          percentUsed: 0.5,
          tokens: 200,
          tokensPerPercent: 400,
          windowStart: iso("10:02"),
          windowEnd: iso("11:58"),
        });
        const week = rows.at(-1);
        assert.strictEqual(week?.startedAt, "2026-03-04T12:00:00.000Z");
        assert.isTrue(week?.partial);
        assert.strictEqual(week?.usedPercent, 180.5);
        assert.deepStrictEqual(week?.tokenEfficiency, {
          kind: "estimate",
          percentUsed: 180.5,
          tokens: 400,
          tokensPerPercent: 400 / 180.5,
          windowStart: iso("00:00"),
          windowEnd: iso("11:58"),
        });
      }).pipe(
        Effect.provide(
          makeMemoryLayer({
            providerInstances: {
              [ProviderInstanceId.make("short")]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                usageAccess: "allowed",
              },
            },
          }),
        ),
      ),
  );

  it.effect("applies 135_UsageQuotaSnapshots cleanly right after 134_PendingGuestConnections", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 134 });

      const preRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 134 ORDER BY migration_id
      `;
      assert.deepStrictEqual(preRows, [{ migration_id: 134, name: "PendingGuestConnections" }]);

      const preQuotaTables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'usage_%'
      `;
      assert.deepStrictEqual(preQuotaTables, []);

      const applied = yield* runMigrations({ toMigrationInclusive: 135 });
      assert.deepStrictEqual(applied, [[135, "UsageQuotaSnapshots"]]);

      const postTables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'usage_%' ORDER BY name
      `;
      assert.deepStrictEqual(
        postTables.map((row) => row.name),
        ["usage_account_epochs", "usage_quota_cycles", "usage_quota_snapshots"],
      );

      const postIndexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'usage_quota_%' ORDER BY name
      `;
      assert.deepStrictEqual(
        postIndexes.map((row) => row.name),
        [
          "usage_quota_cycles_lookup_idx",
          "usage_quota_cycles_observed_idx",
          "usage_quota_cycles_open_idx",
          "usage_quota_snapshots_cycle_idx",
          "usage_quota_snapshots_scope_time_idx",
        ],
      );

      yield* runMigrations();
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "absorbs <= 5m resetsAt jitter, attaches null->concrete resetsAt, and closes on > 5m shift or >= 10 pp reset drop",
    () =>
      Effect.gen(function* () {
        const service = yield* UsageQuotaHistoryService.UsageQuotaHistoryService;
        const scopeKey = providerScopeTargetKey("antigravity-main");

        // 1) Untouched bucket starts with null resetsAt (0%), then receives first concrete resetsAt.
        yield* service.recordWindowSample({
          sourceKind: "provider",
          scopeTargetKey: scopeKey,
          driver: ProviderDriverKind.make("antigravity"),
          window: { id: "g4", kind: "weekly", label: "Gemini 4", usedPercent: 0 },
          observedAt: "2026-08-10T09:00:00.000Z",
        });

        yield* service.recordWindowSample({
          sourceKind: "provider",
          scopeTargetKey: scopeKey,
          driver: ProviderDriverKind.make("antigravity"),
          window: {
            id: "g4",
            kind: "weekly",
            label: "Gemini 4",
            usedPercent: 18,
            resetsAt: "2026-08-10T14:00:00.000Z",
            windowDurationMins: 300,
          },
          observedAt: "2026-08-10T10:00:00.000Z",
        });

        // 2) <= 5m resetsAt jitter (+4m30s, then -2m) stays in the SAME open cycle.
        yield* service.recordWindowSample({
          sourceKind: "provider",
          scopeTargetKey: scopeKey,
          driver: ProviderDriverKind.make("antigravity"),
          window: {
            id: "g4",
            kind: "weekly",
            label: "Gemini 4",
            usedPercent: 42,
            resetsAt: "2026-08-10T14:04:30.000Z",
            windowDurationMins: 300,
          },
          observedAt: "2026-08-10T11:30:00.000Z",
        });

        yield* service.recordWindowSample({
          sourceKind: "provider",
          scopeTargetKey: scopeKey,
          driver: ProviderDriverKind.make("antigravity"),
          window: {
            id: "g4",
            kind: "weekly",
            label: "Gemini 4",
            usedPercent: 60,
            resetsAt: "2026-08-10T14:02:00.000Z",
            windowDurationMins: 300,
          },
          observedAt: "2026-08-10T13:52:00.000Z",
        });

        yield* TestClock.setTime(Date.parse("2026-08-10T13:55:00.000Z"));
        let history = yield* service.getHistory({ scopeTargetKey: scopeKey });
        assert.strictEqual(history.cycles.length, 1);
        assert.strictEqual(history.cycles[0]?.sampleCount, 4);
        assert.strictEqual(history.cycles[0]?.peakUsedPercent, 60);
        assert.strictEqual(history.cycles[0]?.closedAt, null);
        assert.strictEqual(history.cycles[0]?.resetsAt, "2026-08-10T14:02:00.000Z");

        // 3) >= 10 pp drop within 15m of resetsAt closes cycle 1 and starts cycle 2, even without >5m reset shift.
        yield* service.recordWindowSample({
          sourceKind: "provider",
          scopeTargetKey: scopeKey,
          driver: ProviderDriverKind.make("antigravity"),
          window: {
            id: "g4",
            kind: "weekly",
            label: "Gemini 4",
            usedPercent: 0,
            resetsAt: "2026-08-10T14:03:00.000Z",
            windowDurationMins: 300,
          },
          observedAt: "2026-08-10T13:58:00.000Z",
        });

        history = yield* service.getHistory({ scopeTargetKey: scopeKey });
        assert.strictEqual(history.cycles.length, 2);
        const closedByDrop = history.cycles.find((c) => c.closedAt !== null);
        const activeAfterDrop = history.cycles.find((c) => c.closedAt === null);
        assert.ok(closedByDrop);
        assert.ok(activeAfterDrop);
        assert.strictEqual(closedByDrop.peakUsedPercent, 60);
        assert.strictEqual(closedByDrop.observationBadgeKind, "atReset");
        assert.strictEqual(closedByDrop.observationLabel, "At reset");
        assert.strictEqual(activeAfterDrop.lastUsedPercent, 0);

        // 4) > 5m resetsAt shift (+5m01s) closes cycle 2 and opens cycle 3.
        yield* service.recordWindowSample({
          sourceKind: "provider",
          scopeTargetKey: scopeKey,
          driver: ProviderDriverKind.make("antigravity"),
          window: {
            id: "g4",
            kind: "weekly",
            label: "Gemini 4",
            usedPercent: 12,
            resetsAt: "2026-08-10T19:08:01.000Z",
            windowDurationMins: 300,
          },
          observedAt: "2026-08-10T14:15:00.000Z",
        });

        history = yield* service.getHistory({ scopeTargetKey: scopeKey });
        assert.strictEqual(history.cycles.length, 3);
        assert.strictEqual(history.cycles.filter((c) => c.closedAt === null).length, 1);
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "preserves durable usage_account_epochs across restart and rotates epoch_id on sign-in/out or email mismatch",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quota-epoch-restart-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true })),
        );

        const makeDiskServiceLayer = () => {
          const base = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
          const config = ServerConfig.layerTest(process.cwd(), tempDir).pipe(
            Layer.provideMerge(base),
          );
          const sqlite = Sqlite.layerConfig.pipe(Layer.provideMerge(config));
          const settings = ServerSettings.layerTest().pipe(Layer.provideMerge(sqlite));
          return UsageQuotaHistoryService.layer.pipe(Layer.provideMerge(settings));
        };

        const scopeKey = providerScopeTargetKey("claude-main");
        const firstEpochId = yield* Effect.gen(function* () {
          const service = yield* UsageQuotaHistoryService.UsageQuotaHistoryService;
          yield* service.recordProviderSnapshot(
            makeProviderSnapshot({
              instanceId: "claude-main",
              checkedAt: "2026-08-10T10:00:00.000Z",
              usedPercent: 25,
              resetsAt: "2026-08-10T15:00:00.000Z",
              email: "alice@example.com",
            }),
            { nowMs: Date.parse("2026-08-10T10:00:00.000Z") },
          );
          const history = yield* service.getHistory({ scopeTargetKey: scopeKey });
          assert.strictEqual(history.scopes.length, 1);
          return history.scopes[0]!.epochId;
        }).pipe(Effect.provide(makeDiskServiceLayer()), Effect.scoped);

        // Simulated server restart: new runtime opens the same SQLite DB and preserves epochId.
        yield* Effect.gen(function* () {
          const service = yield* UsageQuotaHistoryService.UsageQuotaHistoryService;
          yield* service.recordProviderSnapshot(
            makeProviderSnapshot({
              instanceId: "claude-main",
              checkedAt: "2026-08-10T11:00:00.000Z",
              usedPercent: 40,
              resetsAt: "2026-08-10T15:00:00.000Z",
              email: "alice@example.com",
            }),
            { nowMs: Date.parse("2026-08-10T11:00:00.000Z") },
          );
          let history = yield* service.getHistory({ scopeTargetKey: scopeKey });
          assert.strictEqual(history.scopes[0]?.epochId, firstEpochId);
          assert.strictEqual(history.cycles.length, 1);
          assert.strictEqual(history.cycles[0]?.accountScopeKey, firstEpochId);

          // Auth transitions (sign-out -> sign-in) rotate epochId and close open cycles.
          yield* service.recordAuthTransition({
            scopeTargetKey: scopeKey,
            event: "onSignedOut",
            occurredAt: "2026-08-10T12:00:00.000Z",
          });
          yield* service.recordAuthTransition({
            scopeTargetKey: scopeKey,
            event: "onSignedIn",
            identity: { email: "alice@example.com" },
            occurredAt: "2026-08-10T12:05:00.000Z",
          });
          yield* service.recordProviderSnapshot(
            makeProviderSnapshot({
              instanceId: "claude-main",
              checkedAt: "2026-08-10T12:10:00.000Z",
              usedPercent: 10,
              resetsAt: "2026-08-10T17:00:00.000Z",
              email: "alice@example.com",
            }),
            { nowMs: Date.parse("2026-08-10T12:10:00.000Z") },
          );
          history = yield* service.getHistory({ scopeTargetKey: scopeKey });
          const secondEpochId = history.scopes[0]?.epochId;
          assert.ok(secondEpochId);
          assert.notStrictEqual(secondEpochId, firstEpochId);
          assert.strictEqual(history.cycles.length, 2);

          // Identity email mismatch rotates epochId again.
          yield* service.recordProviderSnapshot(
            makeProviderSnapshot({
              instanceId: "claude-main",
              checkedAt: "2026-08-10T13:00:00.000Z",
              usedPercent: 5,
              resetsAt: "2026-08-10T18:00:00.000Z",
              email: "bob@example.com",
            }),
            { nowMs: Date.parse("2026-08-10T13:00:00.000Z") },
          );
          history = yield* service.getHistory({ scopeTargetKey: scopeKey });
          const thirdEpochId = history.scopes[0]?.epochId;
          assert.ok(thirdEpochId);
          assert.notStrictEqual(thirdEpochId, secondEpochId);
          assert.strictEqual(history.cycles.length, 3);
        }).pipe(Effect.provide(makeDiskServiceLayer()), Effect.scoped);
      }),
  );

  it.effect(
    "does not carry probeFailed stale readings past resetsAt and preserves honest observation labels + capacityStatus unavailable",
    () =>
      Effect.gen(function* () {
        const service = yield* UsageQuotaHistoryService.UsageQuotaHistoryService;
        const scopeKey = providerScopeTargetKey("claude-main");

        yield* service.recordProviderSnapshot(
          makeProviderSnapshot({
            checkedAt: "2026-08-10T10:00:00.000Z",
            usedPercent: 52,
            resetsAt: "2026-08-10T12:00:00.000Z",
            windowDurationMins: 300,
          }),
          { nowMs: Date.parse("2026-08-10T10:00:00.000Z") },
        );

        // Stale probeFailed reading past resetsAt must NOT advance lastObservedAt or create snapshots.
        yield* TestClock.setTime(Date.parse("2026-08-10T12:30:00.000Z"));
        yield* service.recordProviderSnapshot(
          makeProviderSnapshot({
            checkedAt: "2026-08-10T12:30:00.000Z",
            usedPercent: 52,
            resetsAt: "2026-08-10T12:00:00.000Z",
            probeFailed: true,
          }),
          { nowMs: Date.parse("2026-08-10T12:30:00.000Z") },
        );
        yield* service.recordWindowSample({
          sourceKind: "provider",
          scopeTargetKey: scopeKey,
          driver: ProviderDriverKind.make("claudeAgent"),
          window: {
            id: "session",
            kind: "session",
            label: "5h Session",
            usedPercent: 52,
            resetsAt: "2026-08-10T12:00:00.000Z",
          },
          observedAt: "2026-08-10T12:30:00.000Z",
          probeFailed: true,
        });

        let history = yield* service.getHistory({ scopeTargetKey: scopeKey });
        assert.strictEqual(history.capacityStatus, "unavailable");
        assert.strictEqual(history.snapshots.length, 1);
        assert.strictEqual(history.cycles.length, 1);
        assert.strictEqual(history.cycles[0]?.lastObservedAt, "2026-08-10T10:00:00.000Z");
        assert.strictEqual(history.cycles[0]?.observationBadgeKind, "lastObserved");
        assert.strictEqual(history.cycles[0]?.observationLabel, "Last observed: 52% (2h ago)");
        assert.strictEqual(history.cycles[0]?.capacityStatus, "unavailable");

        // Recovery after reset closes old cycle cleanly at 12:00 as partial (2h before reset > 15m).
        yield* TestClock.setTime(Date.parse("2026-08-10T13:00:00.000Z"));
        yield* service.recordProviderSnapshot(
          makeProviderSnapshot({
            checkedAt: "2026-08-10T13:00:00.000Z",
            usedPercent: 8,
            resetsAt: "2026-08-10T18:00:00.000Z",
            windowDurationMins: 300,
          }),
          { nowMs: Date.parse("2026-08-10T13:00:00.000Z") },
        );

        // Second cycle gets an observation 10m before its reset -> "At reset" (<= 15m).
        yield* TestClock.setTime(Date.parse("2026-08-10T17:50:00.000Z"));
        yield* service.recordProviderSnapshot(
          makeProviderSnapshot({
            checkedAt: "2026-08-10T17:50:00.000Z",
            usedPercent: 74,
            resetsAt: "2026-08-10T18:00:00.000Z",
            windowDurationMins: 300,
          }),
          { nowMs: Date.parse("2026-08-10T17:50:00.000Z") },
        );

        history = yield* service.getHistory({ scopeTargetKey: scopeKey });
        assert.strictEqual(history.cycles.length, 2);
        const cycle1 = history.cycles.find((c) => c.resetsAt === "2026-08-10T12:00:00.000Z");
        const cycle2 = history.cycles.find((c) => c.resetsAt === "2026-08-10T18:00:00.000Z");
        assert.strictEqual(cycle1?.completeness, "partial");
        assert.strictEqual(cycle1?.observationBadgeKind, "lastObserved");
        assert.strictEqual(cycle1?.observationLabel, "Last observed: 52% (7h ago)");
        assert.strictEqual(cycle1?.capacityStatus, "unavailable");
        assert.strictEqual(cycle2?.observationBadgeKind, "atReset");
        assert.strictEqual(cycle2?.observationLabel, "At reset");
        assert.strictEqual(cycle2?.msBeforeReset, 10 * 60_000);
        assert.strictEqual(cycle2?.capacityStatus, "unavailable");
        assert.strictEqual(history.scopes[0]?.capacityStatus, "unavailable");

        // Rejects invalid sinceTime > untilTime queries cleanly.
        const badQuery = yield* Effect.exit(
          service.getHistory({
            sinceTime: "2026-08-11T00:00:00.000Z",
            untilTime: "2026-08-10T00:00:00.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(badQuery));
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "enforces usageHistoryRetentionDays pruning (and respects unlimited) while preserving open cycles",
    () =>
      Effect.gen(function* () {
        const seedCycles = (
          service: UsageQuotaHistoryService.UsageQuotaHistoryService["Service"],
        ) =>
          Effect.gen(function* () {
            const scopeKey = providerScopeTargetKey("codex-main");
            // Old closed cycle (> 30 days before Aug 20)
            yield* service.recordWindowSample({
              sourceKind: "provider",
              scopeTargetKey: scopeKey,
              driver: ProviderDriverKind.make("codex"),
              window: {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 80,
                resetsAt: "2026-07-08T00:00:00.000Z",
              },
              observedAt: "2026-07-07T23:55:00.000Z",
            });
            // Recent closed cycle (within 30 days)
            yield* service.recordWindowSample({
              sourceKind: "provider",
              scopeTargetKey: scopeKey,
              driver: ProviderDriverKind.make("codex"),
              window: {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 35,
                resetsAt: "2026-08-10T00:00:00.000Z",
              },
              observedAt: "2026-08-09T23:55:00.000Z",
            });
            // Current open cycle
            yield* service.recordWindowSample({
              sourceKind: "provider",
              scopeTargetKey: scopeKey,
              driver: ProviderDriverKind.make("codex"),
              window: {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 12,
                resetsAt: "2026-08-24T00:00:00.000Z",
              },
              observedAt: "2026-08-20T00:00:00.000Z",
            });
          });

        // 1) Finite retention (30d) prunes only old closed cycle + its snapshots.
        yield* Effect.gen(function* () {
          const service = yield* UsageQuotaHistoryService.UsageQuotaHistoryService;
          yield* seedCycles(service);
          const pruned = yield* service.pruneExpired(Date.parse("2026-08-20T12:00:00.000Z"));
          assert.strictEqual(pruned, 1);
          const history = yield* service.getHistory();
          assert.strictEqual(history.cycles.length, 2);
          assert.strictEqual(history.snapshots.length, 2);
          assert.isTrue(history.cycles.every((c) => c.startedAt >= "2026-08-09"));
        }).pipe(Effect.provide(makeMemoryLayer({ usageHistoryRetentionDays: 30 })));

        // 2) "unlimited" skips pruning.
        yield* Effect.gen(function* () {
          const service = yield* UsageQuotaHistoryService.UsageQuotaHistoryService;
          yield* seedCycles(service);
          const pruned = yield* service.pruneExpired(Date.parse("2026-08-20T12:00:00.000Z"));
          assert.strictEqual(pruned, 0);
          const history = yield* service.getHistory();
          assert.strictEqual(history.cycles.length, 3);
        }).pipe(Effect.provide(makeMemoryLayer({ usageHistoryRetentionDays: "unlimited" })));
      }),
  );

  it.effect(
    "immediately purges SQLite quota snapshots, cycles, and epochs on usageAccess: denied and instance removal",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quota-purge-test-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true })),
        );

        const base = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
        const config = ServerConfig.layerTest(process.cwd(), tempDir).pipe(
          Layer.provideMerge(base),
        );
        const sqlite = Sqlite.layerConfig.pipe(Layer.provideMerge(config));
        const settingsLayer = ServerSettings.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              ServerSecretStore.layer.pipe(Layer.provide(config)),
              ManagedPolicy.layerTest(),
              sqlite,
            ),
          ),
        );
        const fullLayer = UsageQuotaHistoryService.layer.pipe(Layer.provideMerge(settingsLayer));

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const service = yield* UsageQuotaHistoryService.UsageQuotaHistoryService;
          const sql = yield* SqlClient.SqlClient;

          const claudeId = ProviderInstanceId.make("claude-a");
          const codexId = ProviderInstanceId.make("codex-b");
          const limitId = UsageLimitSourceId.make("extra-source");

          yield* settings.updateSettings({
            providerInstances: {
              [claudeId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                usageAccess: "allowed",
                config: {},
              },
              [codexId]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                usageAccess: "allowed",
                config: {},
              },
            },
            usageLimitSources: {
              [limitId]: {
                kind: "http",
                label: "Extra HTTP",
                url: "https://usage.example/limits",
                managementKey: "test-key",
                enabled: true,
              },
            } as NonNullable<ServerSettingsContract["usageLimitSources"]>,
          });

          yield* service.recordProviderSnapshot(
            makeProviderSnapshot({
              instanceId: claudeId,
              driver: "claudeAgent",
              checkedAt: "2026-08-10T10:00:00.000Z",
              usedPercent: 30,
              resetsAt: "2026-08-10T15:00:00.000Z",
            }),
            { nowMs: Date.parse("2026-08-10T10:00:00.000Z") },
          );
          yield* service.recordProviderSnapshot(
            makeProviderSnapshot({
              instanceId: codexId,
              driver: "codex",
              checkedAt: "2026-08-10T10:00:00.000Z",
              usedPercent: 45,
              resetsAt: "2026-08-10T15:00:00.000Z",
            }),
            { nowMs: Date.parse("2026-08-10T10:00:00.000Z") },
          );
          yield* service.recordLimitSourceSnapshot(
            {
              id: limitId,
              kind: "http",
              label: "Extra HTTP",
              checkedAt: "2026-08-10T10:00:00.000Z",
              accounts: [
                {
                  id: "acct-1",
                  driver: ProviderDriverKind.make("codex"),
                  email: "acct1@example.com",
                  usageLimits: {
                    checkedAt: "2026-08-10T10:00:00.000Z",
                    windows: [
                      {
                        id: "weekly",
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: 60,
                        resetsAt: "2026-08-17T00:00:00.000Z",
                      },
                    ],
                  },
                },
              ],
            },
            { nowMs: Date.parse("2026-08-10T10:00:00.000Z") },
          );

          assert.strictEqual((yield* service.getHistory()).cycles.length, 3);

          // 1) Revoke claude-a usageAccess -> immediately purges claude-a from SQLite.
          yield* settings.updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              usageAccess: "denied",
              config: {},
            },
          });

          const afterDenial = yield* service.getHistory();
          assert.strictEqual(afterDenial.cycles.length, 2);
          assert.isFalse(
            afterDenial.cycles.some((c) => c.scopeTargetKey === providerScopeTargetKey(claudeId)),
          );
          const epochsAfterDenial = yield* sql<{ readonly scope_target_key: string }>`
            SELECT scope_target_key FROM usage_account_epochs
          `;
          assert.isFalse(
            epochsAfterDenial.some((r) => r.scope_target_key === providerScopeTargetKey(claudeId)),
          );

          // Denied instance snapshots must also be ignored if re-submitted.
          yield* service.recordProviderSnapshot(
            makeProviderSnapshot({
              instanceId: claudeId,
              driver: "claudeAgent",
              checkedAt: "2026-08-10T11:00:00.000Z",
              usedPercent: 90,
              resetsAt: "2026-08-10T15:00:00.000Z",
            }),
            { nowMs: Date.parse("2026-08-10T11:00:00.000Z") },
          );
          assert.strictEqual((yield* service.getHistory()).cycles.length, 2);

          // 2) Remove codex-b instance -> purges codex-b; remaining limit source still intact.
          yield* settings.updateProviderInstance({
            operation: "remove",
            instanceId: codexId,
          });
          const afterRemove = yield* service.getHistory();
          assert.strictEqual(afterRemove.cycles.length, 1);
          assert.strictEqual(afterRemove.cycles[0]?.sourceKind, "usageLimitSource");

          // 3) Remove limit source via ServerSettings -> purges usageLimitSource:<id>:<acct> cleanly.
          yield* settings.updateSettings({ usageLimitSources: { [limitId]: null } });
          const afterLimitRemove = yield* service.getHistory();
          assert.strictEqual(afterLimitRemove.cycles.length, 0);
          assert.strictEqual(afterLimitRemove.snapshots.length, 0);
          assert.strictEqual(afterLimitRemove.scopes.length, 0);
        }).pipe(Effect.provide(fullLayer), Effect.scoped);
      }),
  );

  it.effect(
    "monotonic resetAt drift at 0% never creates a phantom cycle across randomized schedules and hides legacy 0% phantoms non-destructively",
    () =>
      Effect.gen(function* () {
        const formatIso = (ms: number) => {
          const made = DateTime.make(ms);
          if (made._tag !== "Some") {
            throw new Error(`Invalid timestamp ms: ${ms}`);
          }
          return DateTime.formatIso(made.value);
        };
        let rngState = 0x129a0001;
        const nextInt = (min: number, max: number) => {
          rngState = (rngState + 0x6d2b79f5) >>> 0;
          let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          const unit = ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
          return min + Math.floor(unit * (max - min + 1));
        };

        const service = yield* UsageQuotaHistoryService.UsageQuotaHistoryService;
        const sql = yield* SqlClient.SqlClient;
        const baseMs = Date.parse("2026-09-01T00:00:00.000Z");

        // Property: 25 randomized monotonic forward resetAt drift trajectories at usedPercent === 0
        // (including >5m per-step shifts and cumulative elapsed time past initial resetsAt)
        // collapse into a single open cycle and still split cleanly on a real post-spend reset.
        for (let trial = 0; trial < 25; trial += 1) {
          const scopeKey = providerScopeTargetKey(`agy-drift-${trial}`);
          const durationMins = trial % 2 === 0 ? 300 : 10_080;
          const windowMs = durationMins * 60_000;
          let observedMs = baseMs + trial * 86_400_000;
          let resetMs = observedMs + windowMs;
          const stepCount = nextInt(10, 22);

          for (let step = 0; step < stepCount; step += 1) {
            if (step > 0) {
              const pollDeltaMs = nextInt(6, 35) * 60_000;
              const driftDeltaMs = pollDeltaMs + nextInt(0, 10) * 60_000;
              observedMs += pollDeltaMs;
              resetMs += driftDeltaMs;
            }
            yield* service.recordWindowSample({
              sourceKind: "provider",
              scopeTargetKey: scopeKey,
              driver: ProviderDriverKind.make("antigravity"),
              window: {
                id: "gemini-5h",
                kind: durationMins === 300 ? "session" : "weekly",
                label: "Gemini",
                usedPercent: 0,
                resetsAt: formatIso(resetMs),
                windowDurationMins: durationMins,
              },
              observedAt: formatIso(observedMs),
            });
          }

          let history = yield* service.getHistory({ scopeTargetKey: scopeKey });
          assert.strictEqual(history.cycles.length, 1);
          assert.strictEqual(history.cycles[0]?.closedAt, null);
          assert.strictEqual(history.cycles[0]?.peakUsedPercent, 0);
          assert.strictEqual(history.cycles[0]?.lastUsedPercent, 0);
          assert.strictEqual(history.cycles[0]?.sampleCount, stepCount);
          assert.strictEqual(history.cycles[0]?.resetsAt, formatIso(resetMs));

          // Once real usage begins before reset, the same cycle stays open and locks resetsAt;
          // after that resetsAt passes and usage drops to 0%, a real cycle boundary DOES open cycle 2.
          const spendObservedMs = observedMs + 5 * 60_000;
          const spendPct = nextInt(12, 55);
          yield* service.recordWindowSample({
            sourceKind: "provider",
            scopeTargetKey: scopeKey,
            driver: ProviderDriverKind.make("antigravity"),
            window: {
              id: "gemini-5h",
              kind: durationMins === 300 ? "session" : "weekly",
              label: "Gemini",
              usedPercent: spendPct,
              resetsAt: formatIso(resetMs),
              windowDurationMins: durationMins,
            },
            observedAt: formatIso(spendObservedMs),
          });

          const afterResetObservedMs = resetMs + 2 * 60_000;
          const nextCycleResetMs = afterResetObservedMs + windowMs;
          yield* service.recordWindowSample({
            sourceKind: "provider",
            scopeTargetKey: scopeKey,
            driver: ProviderDriverKind.make("antigravity"),
            window: {
              id: "gemini-5h",
              kind: durationMins === 300 ? "session" : "weekly",
              label: "Gemini",
              usedPercent: 0,
              resetsAt: formatIso(nextCycleResetMs),
              windowDurationMins: durationMins,
            },
            observedAt: formatIso(afterResetObservedMs),
          });

          history = yield* service.getHistory({ scopeTargetKey: scopeKey });
          assert.strictEqual(history.cycles.length, 2);
          const closedCycle = history.cycles.find((c) => c.closedAt !== null);
          const activeCycle = history.cycles.find((c) => c.closedAt === null);
          assert.isDefined(closedCycle);
          assert.isDefined(activeCycle);
          assert.strictEqual(closedCycle?.peakUsedPercent, spendPct);
          assert.strictEqual(activeCycle?.lastUsedPercent, 0);
        }

        // Non-destructive read filtering: legacy pre-fix closed 0% phantom rows are hidden on read
        // without deleting existing SQLite rows.
        const legacyScopeKey = providerScopeTargetKey("legacy-phantom-agy");
        yield* service.recordWindowSample({
          sourceKind: "provider",
          scopeTargetKey: legacyScopeKey,
          driver: ProviderDriverKind.make("antigravity"),
          window: {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini",
            usedPercent: 30,
            resetsAt: "2026-09-30T15:00:00.000Z",
            windowDurationMins: 300,
          },
          observedAt: "2026-09-30T12:00:00.000Z",
        });

        const insertedEpoch = yield* sql<{ readonly account_scope_key: string }>`
          SELECT account_scope_key FROM usage_quota_cycles WHERE scope_target_key = ${legacyScopeKey} LIMIT 1
        `;
        const epochKey = insertedEpoch[0]!.account_scope_key;
        yield* sql`
          INSERT INTO usage_quota_cycles (
            source_kind,
            scope_target_key,
            account_scope_key,
            driver,
            window_id,
            window_kind,
            window_label,
            resets_at,
            window_duration_mins,
            started_at,
            closed_at,
            peak_used_percent,
            last_used_percent,
            last_observed_at,
            sample_count,
            completeness
          )
          VALUES (
            'provider',
            ${legacyScopeKey},
            ${epochKey},
            'antigravity',
            'gemini-5h',
            'session',
            'Gemini',
            '2026-09-30T14:55:00.000Z',
            300,
            '2026-09-30T09:50:00.000Z',
            '2026-09-30T09:55:00.000Z',
            0,
            0,
            '2026-09-30T09:55:00.000Z',
            1,
            'partial'
          )
        `;

        const filtered = yield* service.getHistory({ scopeTargetKey: legacyScopeKey });
        assert.strictEqual(filtered.cycles.length, 1);
        assert.strictEqual(filtered.cycles[0]?.peakUsedPercent, 30);
        const rawRows = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt FROM usage_quota_cycles WHERE scope_target_key = ${legacyScopeKey}
        `;
        assert.strictEqual(rawRows[0]?.cnt, 2);
      }).pipe(Effect.provide(makeMemoryLayer())),
  );
});
