import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

const openDatabaseAsync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseAsync }));

import * as MobileDatabase from "./mobile-database";

describe("offline pull request cache", () => {
  const environmentId =
    "cached-environment" as import("@t3tools/contracts/baseSchemas").EnvironmentId;
  const otherEnvironment =
    "other-environment" as import("@t3tools/contracts/baseSchemas").EnvironmentId;

  /** Holds the next statement starting with `prefix`: `before` it runs, or before it answers. */
  interface Hold {
    readonly prefix: string;
    readonly when: "before" | "after";
    readonly reached: () => void;
    readonly release: Promise<void>;
  }

  async function sqliteDatabase(holds: Array<Hold> = []) {
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA user_version = 1");
    const held = async <A>(sql: string, run: () => A) => {
      const index = holds.findIndex((hold) => sql.trimStart().startsWith(hold.prefix));
      const hold = index === -1 ? undefined : holds.splice(index, 1)[0];
      if (hold === undefined) return run();
      if (hold.when === "after") {
        const result = run();
        hold.reached();
        await hold.release;
        return result;
      }
      hold.reached();
      await hold.release;
      return run();
    };
    const database = {
      execAsync: async (sql: string) => {
        sqlite.exec(sql);
      },
      runAsync: (sql: string, ...args: Array<string | number>) =>
        held(sql, () => sqlite.prepare(sql).run(...args)),
      getFirstAsync: (sql: string, ...args: Array<string | number>) =>
        held(sql, () => sqlite.prepare(sql).get(...args)),
      getAllAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).all(...args),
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

  function hold(prefix: string, when: Hold["when"], holds: Array<Hold>) {
    let release = () => {};
    let reached = () => {};
    const isReached = new Promise<void>((resolve) => {
      reached = resolve;
    });
    holds.push({
      prefix,
      when,
      reached,
      release: new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    return { reached: Effect.promise(() => isReached), release: () => release() };
  }

  it.effect("clears what a save was still writing and answers no read across the clear", () =>
    Effect.gen(function* () {
      const holds: Array<Hold> = [];
      const sqlite = yield* Effect.promise(() => sqliteDatabase(holds));
      const database = yield* MobileDatabase.make;
      const rows = () => sqlite.prepare("SELECT cache_key FROM client_cache").all().length;
      yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, "old");

      const insert = hold("INSERT", "before", holds);
      const save = yield* database
        .saveCache(environmentId, "pull-request", "v1:detail", 1, "new")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* insert.reached;
      const clear = yield* database
        .clearEnvironmentCache(environmentId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      expect(yield* database.loadCache(environmentId, "pull-request", "v1:list")).toEqual(
        Option.none(),
      );
      insert.release();
      yield* Fiber.join(save);
      yield* Fiber.join(clear);
      expect(rows()).toBe(0);

      yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, "old");
      const select = hold("SELECT payload", "after", holds);
      const load = yield* database
        .loadCache(environmentId, "pull-request", "v1:list")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* select.reached;
      yield* database.clearEnvironmentCache(environmentId);
      select.release();
      expect(yield* Fiber.join(load)).toEqual(Option.none());
    }),
  );

  it.effect("a save between two clears does not survive the second", () =>
    Effect.gen(function* () {
      const holds: Array<Hold> = [];
      const sqlite = yield* Effect.promise(() => sqliteDatabase(holds));
      const database = yield* MobileDatabase.make;
      const removal = hold("DELETE FROM client_cache WHERE environment_id = ?", "before", holds);
      const first = yield* database
        .clearEnvironmentCache(environmentId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* removal.reached;
      yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, "between");
      yield* database.saveCache(otherEnvironment, "pull-request", "v1:list", 1, "other");
      yield* database.clearAllCaches;
      removal.release();
      yield* Fiber.join(first);
      yield* database.saveCache(environmentId, "pull-request", "v1:after", 1, "after");
      expect(sqlite.prepare("SELECT cache_key FROM client_cache").all()).toEqual([
        { cache_key: "v1:after" },
      ]);
    }),
  );
});
