import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

const openDatabaseAsync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseAsync }));

import * as MobileDatabase from "./mobile-database";

async function sqliteDatabase(queries: Array<string> = []) {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA user_version = 1");
  const database = {
    execAsync: async (sql: string) => {
      sqlite.exec(sql);
    },
    runAsync: async (sql: string, ...args: Array<string | number>) =>
      sqlite.prepare(sql).run(...args),
    getFirstAsync: async (sql: string, ...args: Array<string | number>) => {
      queries.push(sql);
      return sqlite.prepare(sql).get(...args);
    },
    getAllAsync: async (sql: string, ...args: Array<string | number>) => {
      queries.push(sql);
      return sqlite.prepare(sql).all(...args);
    },
    withExclusiveTransactionAsync: async (run: (transaction: unknown) => Promise<void>) => {
      await run(database);
    },
    closeAsync: async () => {
      sqlite.close();
    },
  };
  openDatabaseAsync.mockResolvedValueOnce(database);
  return sqlite;
}

describe("startup cache rows", () => {
  const machines = Array.from({ length: 20 }, (_, index) => EnvironmentId.make(`machine-${index}`));
  const row = (kind: "shell" | "home-shell", payload: string) => ({
    kind,
    cacheKey: "snapshot",
    schemaVersion: 1,
    payload,
  });

  it.effect("reads the shells and configs of every machine with one lookup query", () =>
    Effect.gen(function* () {
      const queries: Array<string> = [];
      const sqlite = yield* Effect.promise(() => sqliteDatabase(queries));
      const database = yield* MobileDatabase.make;
      for (const id of machines.slice(1)) {
        yield* database.saveCaches(id, [row("shell", `shell ${id}`)]);
        yield* database.saveCache(id, "server-config", "config", 1, `config ${id}`);
      }
      queries.length = 0;

      const load = (kind: "shell" | "server-config", cacheKey: string) =>
        Effect.forEach(machines, (id) => database.loadCache(id, kind, cacheKey), {
          concurrency: "unbounded",
        });
      for (const id of machines) database.readAhead(id, "server-config", "config");
      const shells = yield* load("shell", "snapshot");
      const configs = yield* load("server-config", "config");
      expect(shells.map(Option.getOrNull)).toEqual(
        machines.map((id, index) => (index === 0 ? null : `shell ${id}`)),
      );
      expect(configs.map(Option.getOrNull)).toEqual(
        machines.map((id, index) => (index === 0 ? null : `config ${id}`)),
      );
      expect(queries).toHaveLength(1);
      const plan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${queries[0]}`)
        .all(...machines.flatMap(() => ["", "", "", "", "", ""]))
        .map((step) => String(step.detail));
      expect(plan).toContainEqual(expect.stringMatching(/^SEARCH cache USING PRIMARY KEY/));
      expect(plan).not.toContainEqual(expect.stringMatching(/^SCAN cache/));
    }),
  );

  it.effect("does not give out a row that was read before a write or a clear", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => sqliteDatabase());
      const database = yield* MobileDatabase.make;
      const [first, second] = machines as [EnvironmentId, EnvironmentId];
      const load = (id: EnvironmentId) => database.loadCache(id, "server-config", "config");
      for (const id of [first, second]) {
        yield* database.saveCache(id, "server-config", "config", 1, "old");
        database.readAhead(id, "server-config", "config");
      }
      // Let the early reads finish.
      yield* database.loadCache(first, "shell", "snapshot");
      yield* database.saveCache(first, "server-config", "config", 1, "new");
      const revision = database.cacheRevision(second, "server-config");
      yield* database.saveCaches(second, [row("shell", "{}")]);
      expect(database.cacheRevision(second, "server-config")).toBe(revision);
      yield* database.clearAllCaches;
      expect(database.cacheRevision(second, "server-config")).toBe(revision + 1);
      expect(yield* load(second)).toEqual(Option.none());
    }),
  );

  it.effect("reads list rows at once, and none when the database cannot be read", () =>
    Effect.gen(function* () {
      const sqlite = yield* Effect.promise(() => sqliteDatabase());
      const database = yield* MobileDatabase.make;
      const [first, second, third] = machines as [EnvironmentId, EnvironmentId, EnvironmentId];
      yield* database.saveCaches(first, [row("shell", "full"), row("home-shell", "rows")]);
      yield* database.saveCaches(second, [row("home-shell", "disabled machine")]);
      yield* database.saveCaches(third, [{ ...row("home-shell", "other form"), schemaVersion: 2 }]);
      const closeAsync = vi.fn(async () => {});
      const read = (getAllSync: (sql: string, ...args: Array<string>) => unknown) =>
        MobileDatabase.readCacheRowsSync([first, third], "home-shell", "snapshot", 1, () => ({
          getAllSync: getAllSync as never,
          closeAsync,
        }));
      expect(read((sql, ...args) => sqlite.prepare(sql).all(...args))).toEqual([
        { environmentId: first, payload: "rows" },
      ]);
      expect(
        read(() => {
          throw new Error("no such table: client_cache");
        }),
      ).toEqual([]);
      yield* Effect.promise(() => vi.waitFor(() => expect(closeAsync).toHaveBeenCalledTimes(2)));
    }),
  );
});

describe("offline pull request cache", () => {
  const environmentId = EnvironmentId.make("cached-environment");
  const otherEnvironment = EnvironmentId.make("other-environment");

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

  it.effect(
    "trims pull-request caches by expiry, count, and UTF-8 bytes without touching other scopes",
    () =>
      Effect.gen(function* () {
        const sqlite = yield* Effect.promise(() => sqliteDatabase());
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

  it.effect("skips schema migration on reopen once user_version is current", () =>
    Effect.gen(function* () {
      const { DatabaseSync } = yield* Effect.promise(() => import("node:sqlite"));
      const sqlite = new DatabaseSync(":memory:");
      sqlite.exec("PRAGMA user_version = 1");
      const withExclusiveTransactionAsync = vi.fn(
        async (run: (transaction: unknown) => Promise<void>) => {
          await run(database);
        },
      );
      const database = {
        execAsync: async (sql: string) => {
          sqlite.exec(sql);
        },
        runAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).run(...args),
        getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).get(...args),
        getAllAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).all(...args),
        withExclusiveTransactionAsync,
        closeAsync: async () => undefined,
      };
      openDatabaseAsync.mockResolvedValueOnce(database).mockResolvedValueOnce(database);

      const first = yield* MobileDatabase.make;
      yield* first.saveCache(environmentId, "shell", "snapshot", 1, '{"ok":true}');
      expect(withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);

      const reopened = yield* MobileDatabase.make;
      expect(withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);
      expect(yield* reopened.loadCache(environmentId, "shell", "snapshot")).toEqual(
        Option.some('{"ok":true}'),
      );
      sqlite.close();
    }),
  );
});
