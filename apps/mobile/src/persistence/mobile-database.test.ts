import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { afterEach, vi } from "vite-plus/test";

const openDatabaseSync = vi.hoisted(() => vi.fn());
const openDatabaseAsync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({
  get openDatabaseSync() {
    return openDatabaseSync.getMockImplementation() === undefined &&
      openDatabaseSync.mock.calls.length === 0 &&
      useAsyncOpen.value
      ? undefined
      : openDatabaseSync;
  },
  openDatabaseAsync,
}));

const useAsyncOpen = vi.hoisted(() => ({ value: false }));

import * as MobileDatabase from "./mobile-database";

afterEach(() => {
  useAsyncOpen.value = false;
  MobileDatabase.resetSharedMobileDatabaseForTests();
  openDatabaseSync.mockReset();
  openDatabaseAsync.mockReset();
});

describe("mobile database", () => {
  const environmentId = "cached-environment" as import("@t3tools/contracts").EnvironmentId;
  const otherEnvironment = "other-environment" as import("@t3tools/contracts").EnvironmentId;

  async function sqliteDatabase(userVersion = 0) {
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`PRAGMA user_version = ${userVersion}`);
    const execSync = vi.fn((sql: string) => {
      sqlite.exec(sql);
    });
    const database = {
      execSync,
      getFirstSync: (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).get(...args),
      runSync: (sql: string, ...args: Array<string | number>) => sqlite.prepare(sql).run(...args),
      withTransactionSync: (task: () => void) => {
        sqlite.exec("BEGIN");
        task();
        sqlite.exec("COMMIT");
      },
      closeSync: () => sqlite.close(),
      runAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).run(...args),
      getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).get(...args),
      getAllAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).all(...args),
      closeAsync: async () => {
        sqlite.close();
      },
    };
    openDatabaseSync.mockReturnValueOnce(database);
    return { sqlite, execSync };
  }

  it.effect("restores saved records and clears them with the environment", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => sqliteDatabase());
      const database = yield* MobileDatabase.make;
      yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, '{"entries":[]}');
      yield* database.saveCache(otherEnvironment, "pull-request", "v1:list", 1, "other");
      expect(yield* database.loadCache(environmentId, "pull-request", "v1:list")).toEqual(
        Option.some('{"entries":[]}'),
      );
      yield* database.clearEnvironmentCache(environmentId);
      expect((yield* database.loadCache(environmentId, "pull-request", "v1:list"))._tag).toBe(
        "None",
      );
      expect((yield* database.loadCache(otherEnvironment, "pull-request", "v1:list"))._tag).toBe(
        "Some",
      );
    }),
  );

  it.effect("creates client_boot_snapshot and skips DDL when schema version is current", () =>
    Effect.gen(function* () {
      const fresh = yield* Effect.promise(() => sqliteDatabase(0));
      yield* MobileDatabase.make;
      expect(fresh.execSync.mock.calls.some(([sql]) => sql.includes("client_boot_snapshot"))).toBe(
        true,
      );
      expect(fresh.sqlite.prepare("PRAGMA user_version").get()).toEqual({
        user_version: MobileDatabase.MOBILE_DATABASE_SCHEMA_VERSION,
      });

      const upgraded = yield* Effect.promise(() => sqliteDatabase(1));
      yield* MobileDatabase.make;
      expect(
        upgraded.execSync.mock.calls.some(([sql]) => sql.includes("client_boot_snapshot")),
      ).toBe(true);
      expect(upgraded.sqlite.prepare("PRAGMA user_version").get()).toEqual({
        user_version: MobileDatabase.MOBILE_DATABASE_SCHEMA_VERSION,
      });

      const current = yield* Effect.promise(() =>
        sqliteDatabase(MobileDatabase.MOBILE_DATABASE_SCHEMA_VERSION),
      );
      yield* MobileDatabase.make;
      expect(current.execSync.mock.calls.some(([sql]) => sql.includes("CREATE TABLE"))).toBe(false);
      expect(
        current.execSync.mock.calls.some(([sql]) => sql.includes("PRAGMA busy_timeout = 5000;")),
      ).toBe(true);
    }),
  );

  it.effect("closes the async handle when its migration fails", () =>
    Effect.gen(function* () {
      useAsyncOpen.value = true;
      const closeAsync = vi.fn(async () => undefined);
      openDatabaseAsync.mockResolvedValueOnce({
        execAsync: vi.fn(async () => {
          throw new Error("disk full");
        }),
        closeAsync,
      });

      const database = yield* MobileDatabase.make;
      const error = yield* Effect.flip(database.loadPreferencesJson);
      expect(error.operation).toBe("migrate");
      expect(closeAsync).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect(
    "trims pull-request caches by expiry, count, and UTF-8 bytes without touching other scopes",
    () =>
      Effect.gen(function* () {
        const { sqlite } = yield* Effect.promise(() => sqliteDatabase());
        const database = yield* MobileDatabase.make;
        const now = 1_700_000_000_000;
        using _now = vi.spyOn(Date, "now").mockReturnValue(now);

        const insert = sqlite.prepare(
          `INSERT INTO client_cache (environment_id, kind, cache_key, schema_version, payload, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
        );
        // 30-day expired entry and other environment / kind entries that must be untouched.
        insert.run(
          environmentId,
          "pull-request",
          "expired",
          "old",
          now - 30 * 24 * 60 * 60_000 - 1,
        );
        insert.run(
          otherEnvironment,
          "pull-request",
          "other-env",
          "x".repeat(1024),
          now - 40 * 24 * 60 * 60_000,
        );
        insert.run(environmentId, "other-kind", "other-kind", "keep", now - 40 * 24 * 60 * 60_000);

        // Fill 8 entries of 4 MiB each using 4-byte UTF-8 emojis (1,048,576 code points = 4 MiB)
        // plus tied timestamps to exercise deterministic `ORDER BY updated_at DESC, cache_key` eviction.
        const fourMibUtf8 = "😀".repeat(1024 * 1024);
        for (let index = 0; index < 8; index += 1) {
          insert.run(environmentId, "pull-request", `patch-${index}`, fourMibUtf8, now - 1_000);
        }

        // Adding a newest entry pushes total over 32 MiB, evicting the expired entry and `patch-7` (highest key on tie).
        yield* database.saveCache(environmentId, "pull-request", "newest", 1, "ok");

        const remaining = (
          sqlite
            .prepare(
              "SELECT cache_key FROM client_cache WHERE environment_id = ? AND kind = 'pull-request' ORDER BY cache_key",
            )
            .all(environmentId) as Array<{ readonly cache_key: string }>
        ).map((row) => row.cache_key);

        expect(remaining).toEqual([
          "newest",
          "patch-0",
          "patch-1",
          "patch-2",
          "patch-3",
          "patch-4",
          "patch-5",
          "patch-6",
        ]);

        // Verify other environment and other kind rows survived intact.
        const untouched = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM client_cache WHERE environment_id = ? OR kind = ?",
          )
          .get(otherEnvironment, "other-kind") as { readonly count: number };
        expect(untouched.count).toBe(2);

        // Verify 256-row cap with small entries.
        sqlite.exec(
          `DELETE FROM client_cache WHERE environment_id = '${environmentId}' AND kind = 'pull-request'`,
        );
        for (let index = 0; index < 257; index += 1) {
          insert.run(
            environmentId,
            "pull-request",
            `row-${String(index).padStart(3, "0")}`,
            "x",
            now - 1_000,
          );
        }
        yield* database.saveCache(environmentId, "pull-request", "row-top", 1, "x");
        const countRow = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM client_cache WHERE environment_id = ? AND kind = 'pull-request'",
          )
          .get(environmentId) as { readonly count: number };
        expect(countRow.count).toBe(256);
      }),
  );
});
