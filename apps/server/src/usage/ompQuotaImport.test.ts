// oxlint-disable effecttsgo/node-builtin-import -- Synthetic OMP file; T3 uses an isolated database.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSettings from "../serverSettings.ts";
import * as History from "./UsageQuotaHistoryService.ts";
import { readUsageQuotaHistoryWithEfficiency } from "./quotaEfficiencyAttribution.ts";
import migrateQuota from "../persistence/Migrations/135_UsageQuotaSnapshots.ts";
import { runOmpQuotaImport } from "./ompQuotaImport.ts";

const policy = { usageHistoryRetentionDays: 92, providerInstances: {} };

it.effect(
  "imports corrected OMP samples without touching native quota or inferring account membership",
  () =>
    Effect.gen(function* () {
      NodeFS.mkdirSync("tmp", { recursive: true });
      const dir = NodeFS.mkdtempSync(NodePath.join("tmp", "omp-quota-"));
      const path = NodePath.join(dir, "agent.db");
      const db = new NodeSqlite.DatabaseSync(path);
      const target = NodePath.join(dir, "t3.sqlite");
      yield* migrateQuota.pipe(Effect.provide(NodeSqliteClient.layer({ filename: target })));
      const t3 = new NodeSqlite.DatabaseSync(target);
      try {
        db.exec(`CREATE TABLE usage_history (
        id INTEGER PRIMARY KEY, recorded_at INTEGER, provider TEXT, account_key TEXT,
        limit_id TEXT, window_label TEXT, used_fraction REAL, status TEXT, resets_at INTEGER
      )`);
        const hour = 3600000;
        const now = Date.parse("2026-12-12T12:00:00Z");
        const insert = db.prepare(
          "INSERT INTO usage_history VALUES (?, ?, 'openai-codex', ?, 'opaque-limit', '5 hours', ?, 'ok', ?)",
        );
        insert.run(1, now - 6 * hour, "secret-a", 0, now - hour);
        insert.run(2, now - hour - 60000, "secret-a", 0.84, now - hour);
        insert.run(3, now - 60000, "secret-a", 0.01, now + 4 * hour);
        insert.run(4, now - 60000, "secret-b", 0.7, 0);
        insert.run(5, now - 100 * 24 * hour, "secret-b", 0.8, null);
        insert.run(6, now, "secret-b", 1.5, null);
        t3.exec(`INSERT INTO usage_account_epochs VALUES ('provider:codex', 'original', NULL, NULL, 'native');
        INSERT INTO usage_quota_cycles VALUES (1,'provider','provider:codex','original','codex','native',
          'session','Native',NULL,NULL,'native',NULL,11,11,'native',1,'partial');
        INSERT INTO usage_quota_snapshots VALUES (1,NULL,'provider','provider:codex','original','codex',
          'native','session','Native',11,NULL,NULL,'native',1);
        BEGIN`);
        const options = { sourcePath: path, settings: policy, nowMs: now };
        const read = () => ({
          snapshots: t3.prepare("SELECT * FROM usage_quota_snapshots ORDER BY id").all(),
          cycles: t3.prepare("SELECT * FROM usage_quota_cycles ORDER BY id").all(),
          epochs: t3.prepare("SELECT * FROM usage_account_epochs ORDER BY scope_target_key").all(),
        });
        const native = read();
        const preview = runOmpQuotaImport(t3, "preview", options);
        const fresh = new NodeSqlite.DatabaseSync(":memory:");
        try {
          fresh.exec("PRAGMA query_only = ON");
          assert.deepStrictEqual(runOmpQuotaImport(fresh, "preview", options), preview);
          assert.strictEqual(runOmpQuotaImport(fresh, "preview-delete").removed, 0);
          assert.deepStrictEqual(fresh.prepare("SELECT name FROM sqlite_schema").all(), []);
        } finally {
          fresh.close();
        }
        assert.strictEqual(preview.added, 4);
        assert.strictEqual(preview.skipped, 2);
        assert.deepStrictEqual(read(), native);
        assert.deepStrictEqual(runOmpQuotaImport(t3, "apply", options), preview);
        const before = read();
        assert.notInclude(JSON.stringify(before), "secret-");
        assert.notInclude(JSON.stringify(before), "opaque-limit");
        assert.strictEqual(before.epochs.length, 3);
        assert.strictEqual(before.snapshots.length, 5);
        const complete = before.cycles.find((cycle) => cycle.sample_count === 2);
        assert.strictEqual(complete?.peak_used_percent, 84);
        assert.strictEqual(complete?.completeness, "complete");
        const invalid = before.cycles.find((cycle) => cycle.last_used_percent === 70);
        assert.strictEqual(invalid?.resets_at, null);
        assert.strictEqual(invalid?.completeness, "partial");
        assert.strictEqual(runOmpQuotaImport(t3, "apply", options).changedSeries, 0);
        assert.deepStrictEqual(read(), before);
        db.exec(
          "UPDATE usage_history SET used_fraction = 0.42, recorded_at = recorded_at + 1 WHERE id = 2",
        );
        const result = runOmpQuotaImport(t3, "apply", options);
        assert.strictEqual(result.corrected, 1);
        assert.strictEqual(result.added, 0);
        const after = read();
        assert.strictEqual(after.snapshots.length, 5);
        assert.strictEqual(
          after.cycles.find((cycle) => cycle.sample_count === 2)?.peak_used_percent,
          42,
        );
        t3.exec("COMMIT");
        const settingsLayer = ServerSettings.layerTest();
        const historyLayer = Layer.provideMerge(
          History.layer,
          Layer.mergeAll(NodeSqliteClient.layer({ filename: target }), settingsLayer),
        );
        yield* TestClock.setTime(now);
        yield* Effect.gen(function* () {
          const history = yield* History.UsageQuotaHistoryService;
          const serverSettings = yield* ServerSettings.ServerSettingsService;
          const scopeTargetKey = String(complete!.scope_target_key);
          const result = yield* readUsageQuotaHistoryWithEfficiency(
            { scopeTargetKey, includeTokenEfficiency: true, includeModelEfficiencies: true },
            {
              usageQuotaHistory: history,
              serverSettings,
              providerRegistry: { getProviders: Effect.succeed([]) },
              usageLimitSources: { current: Effect.succeed([]) },
              usage: {
                queryTokenAttribution: () => Effect.die("No native instance owns OMP samples"),
              },
            },
          );
          assert.strictEqual(result.snapshots.length, 3);
          assert.strictEqual(result.cycles.length, 2);
          assert.isTrue(
            result.cycles.every((cycle) => cycle.tokenEfficiency?.kind === "unavailable"),
          );
          assert.deepStrictEqual(result.modelEfficiencies ?? [], []);
        }).pipe(Effect.provide(historyLayer));
        t3.exec("BEGIN");
        assert.strictEqual(runOmpQuotaImport(t3, "preview-delete").removed, 4);
        assert.deepStrictEqual(read(), after);
        assert.strictEqual(runOmpQuotaImport(t3, "delete").removed, 4);
        assert.strictEqual(runOmpQuotaImport(t3, "delete").removed, 0);
        assert.deepStrictEqual(read(), native);
        const denied = runOmpQuotaImport(t3, "apply", {
          ...options,
          settings: {
            ...policy,
            providerInstances: {
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                usageAccess: "denied",
                config: {},
              },
            },
          },
        });
        assert.strictEqual(denied.added, 0);
        t3.exec("ROLLBACK");
        assert.deepStrictEqual(read(), after);
        yield* Effect.gen(function* () {
          const history = yield* History.UsageQuotaHistoryService;
          assert.strictEqual(yield* history.pruneExpired(now + 100 * 24 * hour), 3);
        }).pipe(Effect.provide(historyLayer));
        assert.deepStrictEqual(read(), native);
      } finally {
        t3.close();
        db.close();
        NodeFS.rmSync(dir, { recursive: true });
      }
    }),
);
