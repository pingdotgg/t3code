import type { SQLiteDatabase } from "expo-sqlite";
import { describe, expect, it } from "@effect/vitest";
import { THREAD_CACHE_LIMITS } from "@t3tools/client-runtime/platform/thread-cache-ledger";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

import * as MobileDatabase from "./mobile-database";
import { makeSqliteTestDatabase } from "./mobile-database.testkit";
import * as MobilePreferences from "./mobile-preferences";
import * as MobileSecureStorage from "./mobile-secure-storage";

vi.mock("expo-secure-store", () => ({}));

const openTestDatabase = Effect.fn("openTestDatabase")(function* (
  options?: Parameters<typeof makeSqliteTestDatabase>[0],
) {
  const { database: native, ...made } = yield* Effect.promise(() =>
    makeSqliteTestDatabase(options),
  );
  return { ...made, database: yield* MobileDatabase.make(async () => native) };
});

describe("startup cache rows", () => {
  const machines = Array.from({ length: 20 }, (_, index) => EnvironmentId.make(`machine-${index}`));
  const [first, second, third] = machines as [EnvironmentId, EnvironmentId, EnvironmentId];
  const row = (kind: "shell" | "server-config", cacheKey: string, payload: string) => ({
    kind,
    cacheKey,
    schemaVersion: 1,
    payload,
  });
  const shellRows = (payload: string) => [
    row("shell", "snapshot", payload),
    row("shell", "home", `home of ${payload}`),
  ];
  const configRow = (settings: object) =>
    row("server-config", "config", JSON.stringify({ config: { settings } }));

  it.effect("reads the shells and configs of every machine with one lookup query", () =>
    Effect.gen(function* () {
      const queries: Array<string> = [];
      const { sqlite, database } = yield* openTestDatabase({ queries });
      for (const id of machines.slice(1)) {
        yield* database.saveCaches(id, [row("shell", "snapshot", `shell ${id}`)], 0);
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
      const { database } = yield* openTestDatabase();
      const load = (id: EnvironmentId) => database.loadCache(id, "server-config", "config");
      for (const id of [first, second]) {
        yield* database.saveCache(id, "server-config", "config", 1, "old");
        database.readAhead(id, "server-config", "config");
      }
      // Let the early reads finish.
      yield* database.loadCache(first, "shell", "snapshot");
      yield* database.saveCache(first, "server-config", "config", 1, "new");
      expect(yield* load(first)).toEqual(Option.some("new"));

      const revision = database.cacheRevision(second, "server-config");
      yield* database.saveCaches(second, shellRows("{}"), 0);
      expect(database.cacheRevision(second, "server-config")).toBe(revision);
      yield* database.clearAllCaches;
      expect(database.cacheRevision(second, "server-config")).toBe(revision + 2);
      expect(yield* load(second)).toEqual(Option.none());
    }),
  );

  it.effect("gives out the thread read at launch once, and not after a clear", () =>
    Effect.gen(function* () {
      const queries: Array<string> = [];
      const { sqlite, database, openSync } = yield* openTestDatabase({ queries });
      sqlite
        .prepare("INSERT INTO client_cache VALUES (?, 'thread', 'thread-1', 1, 'cached', 1)")
        .run(first);
      const load = database.loadCache(first, "thread", "thread-1");
      queries.length = 0;
      MobileDatabase.readLaunchThreadRowSync(first, "thread-1", openSync);
      expect(yield* load).toEqual(Option.some("cached"));
      expect(queries).toHaveLength(0);
      expect(yield* load).toEqual(Option.some("cached"));
      expect(queries).toHaveLength(1);

      MobileDatabase.readLaunchThreadRowSync(first, "thread-1", openSync);
      yield* database.clearEnvironmentCache(first);
      expect(yield* load).toEqual(Option.none());
    }),
  );

  it.effect("writes in the order asked, and nothing that was encoded before a clear", () =>
    Effect.gen(function* () {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { sqlite, database } = yield* openTestDatabase({
        // The first write is on its way to SQLite when the others are asked for.
        hold: (sql) => {
          if (!sql.includes("INSERT")) return undefined;
          started.resolve();
          return release.promise;
        },
      });
      const clears = database.clearCount(first);
      const fork = Effect.forkChild({ startImmediately: true });
      const saved = yield* database.saveCaches(first, shellRows("before"), clears).pipe(fork);
      yield* Effect.promise(() => started.promise);
      const cleared = yield* database.clearEnvironmentCache(first).pipe(fork);
      const late = yield* database.saveCaches(first, shellRows("late"), clears).pipe(fork);
      const other = yield* database.saveCaches(second, shellRows("other"), 0).pipe(fork);
      // Time for a clear that does not wait its turn.
      yield* database.loadCache(first, "shell", "snapshot");
      release.resolve();
      yield* Fiber.join(saved);
      yield* Fiber.join(cleared);
      expect(yield* Fiber.join(late)).toBe(false);
      expect(yield* Fiber.join(other)).toBe(true);
      const stored = () =>
        sqlite.prepare("SELECT DISTINCT environment_id AS id FROM client_cache").all();
      expect(stored().map(({ id }) => id)).toEqual([second]);

      const count = database.clearCount(second);
      yield* database.clearAllCaches;
      expect(yield* database.saveCaches(second, shellRows("late"), count)).toBe(false);
      expect(stored()).toEqual([]);
    }),
  );

  it.effect("reads list rows only with the shell they were saved with and a stored config", () =>
    Effect.gen(function* () {
      const { sqlite, openSync, database } = yield* openTestDatabase();
      const settings = {
        hideTaggedThreads: true,
        hiddenThreadTags: ["private"],
        snoozePresets: [{ kind: "after", minutes: 45 }],
      };
      for (const id of [first, second, third]) {
        yield* database.saveCaches(id, shellRows(id), 0);
        yield* database.saveCaches(id, [configRow(settings)], 0);
      }
      const read = (ids: ReadonlyArray<EnvironmentId> = [first, second, third]) =>
        MobileDatabase.readHomeRowsSync(ids, 1, 1, openSync).rows.map(
          ({ environmentId }) => environmentId,
        );
      const row = {
        environmentId: first,
        payload: `home of ${first}`,
        listSettings: '[true,["private"],null,[{"kind":"after","minutes":45}]]',
        configDigest: null,
      };
      expect(MobileDatabase.readHomeRowsSync([first], 1, 1, openSync).rows).toEqual([row]);
      // The digest stands for a config that only its own version can read.
      const digested = {
        ...configRow(settings),
        payload: JSON.stringify({ config: { settings }, digest: "d1" }),
      };
      yield* database.saveCaches(first, [digested], 0);
      expect(MobileDatabase.readHomeRowsSync([first], 1, 1, openSync).rows).toEqual([
        { ...row, configDigest: "d1" },
      ]);
      expect(MobileDatabase.readHomeRowsSync([first], 1, 2, openSync).rows).toEqual([row]);
      const hostNamed = {
        ...digested,
        payload: JSON.stringify({
          config: { settings },
          digest: "d1",
          hostDigest: { digest: "h1" },
        }),
      };
      yield* database.saveCaches(first, [hostNamed], 0);
      expect(MobileDatabase.readHomeRowsSync([first], 1, 1, openSync).rows).toEqual([
        { ...row, configDigest: "h1" },
      ]);
      expect(read([first, third]).sort()).toEqual([first, third]);
      // One damaged config costs only its own environment the early rows.
      yield* database.saveCache(second, "server-config", "config", 1, "{broken");
      expect(read().sort()).toEqual([first, third]);
      yield* database.saveCaches(second, [configRow(settings)], 0);
      expect(read()).toHaveLength(3);
      // Another version's row is no row, but its shell is still there to load.
      const unknown = EnvironmentId.make("never-connected");
      expect(MobileDatabase.readHomeRowsSync([first, unknown], 2, 1, openSync)).toEqual({
        rows: [],
        withoutShell: [unknown],
      });

      // An older app version after a rollback: it writes or removes only the shell it knows.
      sqlite
        .prepare(
          `UPDATE client_cache SET payload = 'newer', updated_at = updated_at + 1
           WHERE environment_id = ? AND cache_key = 'snapshot'`,
        )
        .run(first);
      yield* database.removeCache(second, "shell", "snapshot");
      yield* database.removeCache(third, "server-config", "config");
      expect(read()).toEqual([]);

      const closed = Promise.withResolvers<void>();
      const closeAsync = vi.fn(async () => closed.resolve());
      expect(
        MobileDatabase.readHomeRowsSync([first], 1, 1, () => ({
          getAllSync: () => {
            throw new Error("no such table: client_cache");
          },
          closeAsync,
        })),
      ).toEqual({ rows: [], withoutShell: [] });
      yield* Effect.promise(() => closed.promise);
      expect(closeAsync).toHaveBeenCalledOnce();
    }),
  );

  it.effect("adds no home row once another shell was saved, also in the same millisecond", () =>
    Effect.gen(function* () {
      const { sqlite, database } = yield* openTestDatabase();
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const home = () =>
        sqlite
          .prepare("SELECT payload FROM client_cache WHERE environment_id = ? AND cache_key = ?")
          .get(first, "home")?.payload;
      const readShell = Effect.gen(function* () {
        const revision = database.cacheRevision(first, "shell");
        const stored = yield* database.loadCacheRow(first, "shell", "snapshot");
        return { revision, ...Option.getOrThrow(stored) };
      });
      // An older app version stores no home row.
      yield* database.saveCaches(first, [row("shell", "snapshot", "older")], 0);
      const older = yield* readShell;
      yield* database.saveCaches(first, shellRows("newer"), 0);
      const newer = yield* readShell;
      expect(newer.updatedAt).toBe(older.updatedAt);
      yield* database.addHomeRow(first, 1, "home of older", older.updatedAt, older.revision);
      expect(home()).toBe("home of newer");

      yield* database.addHomeRow(first, 1, "added", newer.updatedAt, newer.revision + 2);
      expect(home()).toBe("added");
    }),
  );

  it.effect("never reads a whole shell to find out when it was written", () =>
    Effect.gen(function* () {
      const { sqlite } = yield* openTestDatabase();
      const plans: Array<ReadonlyArray<string>> = [];
      MobileDatabase.readHomeRowsSync([first], 1, 1, () => ({
        getAllSync: ((sql: string, ...args: Array<string>) => {
          plans.push(
            sqlite
              .prepare(`EXPLAIN QUERY PLAN ${sql}`)
              .all(...args)
              .map((step) => String(step.detail)),
          );
          return [];
        }) as never,
        closeAsync: async () => {},
      }));
      expect(plans[0]).toEqual([
        expect.stringMatching(
          /^SEARCH client_cache USING PRIMARY KEY \(environment_id=\? AND kind=\? AND cache_key=\?\)/,
        ),
      ]);
      expect(plans[1]).toContainEqual(
        expect.stringMatching(
          /^SEARCH shell USING COVERING INDEX client_cache_environment_updated/,
        ),
      );
    }),
  );

  it.effect("can still be listed by the app version before list rows, after a rollback", () =>
    Effect.gen(function* () {
      const { sqlite, database } = yield* openTestDatabase();
      yield* database.saveCaches(first, shellRows("{}"), 0);
      // That version fails to list any cache, and so to clear it, when it meets another kind.
      const known = [
        "shell",
        "thread",
        "server-config",
        "vcs-refs",
        "project-favicon",
        "pull-request",
      ];
      const kinds = sqlite.prepare("SELECT DISTINCT kind FROM client_cache").all();
      expect(known).toEqual(expect.arrayContaining(kinds.map(({ kind }) => kind)));
      expect(yield* database.inspectCaches).toMatchObject([{ kind: "shell", recordCount: 2 }]);
    }),
  );

  it.effect("keeps the phone's hinge out of the cache rows that a rollback has to list", () =>
    Effect.gen(function* () {
      const { sqlite, database } = yield* openTestDatabase();
      const preferences = MobilePreferences.layer.pipe(
        Layer.provide(Layer.succeed(MobileDatabase.MobileDatabase, database)),
        Layer.provide(
          Layer.succeed(MobileSecureStorage.MobileSecureStorage, {
            getItem: () => Effect.succeed(null),
            setItem: () => Effect.void,
            removeItem: () => Effect.void,
          }),
        ),
      );
      const store = yield* MobilePreferences.MobilePreferencesStore.pipe(
        Effect.provide(preferences),
      );
      yield* store.savePatch({ hingelessDeviceModel: "iPhone16,1" });
      expect((yield* store.load).hingelessDeviceModel).toBe("iPhone16,1");
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM client_cache").get()).toEqual({
        count: 0,
      });
      expect(yield* database.inspectCaches).toEqual([]);
      yield* store.savePatch({ hingelessDeviceModel: null });
      expect(yield* store.load).toEqual({});
    }),
  );
});

describe("offline pull request cache", () => {
  const environmentId = EnvironmentId.make("cached-environment");
  const otherEnvironment = EnvironmentId.make("other-environment");

  it.effect("restores saved records and clears them with the environment", () =>
    Effect.gen(function* () {
      const { database } = yield* openTestDatabase();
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
    "trims pull-request and thread caches by expiry, count, and UTF-8 bytes without touching other scopes",
    () =>
      Effect.gen(function* () {
        const { sqlite, database } = yield* openTestDatabase();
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

        // Saved threads have their own limit.
        for (let index = 0; index < THREAD_CACHE_LIMITS.rows + 10; index += 1) {
          insert.run(environmentId, "thread", `thread-${index}`, "x", now - 1_000);
        }
        yield* database.saveCache(environmentId, "thread", "newest", 8, "x");
        const threads = (
          sqlite
            .prepare(
              "SELECT cache_key FROM client_cache WHERE environment_id = ? AND kind = 'thread'",
            )
            .all(environmentId) as Array<{ readonly cache_key: string }>
        ).map((row) => row.cache_key);
        expect(threads).toHaveLength(THREAD_CACHE_LIMITS.rows);
        expect(threads).toContain("newest");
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
      const open = async () => database as unknown as SQLiteDatabase;

      const first = yield* MobileDatabase.make(open);
      yield* first.saveCache(environmentId, "shell", "snapshot", 1, '{"ok":true}');
      expect(withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);

      const reopened = yield* MobileDatabase.make(open);
      expect(withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);
      expect(yield* reopened.loadCache(environmentId, "shell", "snapshot")).toEqual(
        Option.some('{"ok":true}'),
      );
      sqlite.close();
    }),
  );
});
