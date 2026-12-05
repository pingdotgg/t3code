import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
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

  it.effect("sets PRAGMA busy_timeout = 5000 on the async migration path too", () =>
    Effect.gen(function* () {
      useAsyncOpen.value = true;
      const execAsync = vi.fn(async (_sql: string) => undefined);
      const asyncDb = {
        execAsync,
        getFirstAsync: vi.fn(async () => ({
          user_version: MobileDatabase.MOBILE_DATABASE_SCHEMA_VERSION,
        })),
        withExclusiveTransactionAsync: vi.fn(),
        closeAsync: vi.fn(async () => undefined),
      };
      openDatabaseAsync.mockResolvedValueOnce(asyncDb);

      yield* MobileDatabase.make;
      expect(
        execAsync.mock.calls.some(
          ([sql]) => typeof sql === "string" && sql.includes("PRAGMA busy_timeout = 5000;"),
        ),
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
    "keeps managedDatabase guarded until closeAsync settles so no concurrent handle opens",
    () =>
      Effect.gen(function* () {
        let resolveClose!: () => void;
        const closePromise = new Promise<void>((resolve) => {
          resolveClose = resolve;
        });
        const firstDb = {
          execSync: vi.fn(),
          getFirstSync: vi.fn(() => ({
            user_version: MobileDatabase.MOBILE_DATABASE_SCHEMA_VERSION,
          })),
          withTransactionSync: vi.fn(),
          closeAsync: vi.fn(() => closePromise),
        };
        const secondDb = {
          execSync: vi.fn(),
          getFirstSync: vi.fn(() => ({
            user_version: MobileDatabase.MOBILE_DATABASE_SCHEMA_VERSION,
          })),
          withTransactionSync: vi.fn(),
          closeAsync: vi.fn(async () => undefined),
        };
        openDatabaseSync.mockReturnValueOnce(firstDb).mockReturnValueOnce(secondDb);

        const scope = yield* Scope.make();
        yield* MobileDatabase.make.pipe(Scope.provide(scope));
        expect(MobileDatabase.getSharedMobileDatabaseSync()).toBe(firstDb);
        expect(openDatabaseSync).toHaveBeenCalledTimes(1);

        const closingFiber = yield* Effect.forkChild(Scope.close(scope, Exit.void));
        yield* Effect.yieldNow;
        expect(firstDb.closeAsync).toHaveBeenCalledTimes(1);
        // While closeAsync is still pending, sync callers must neither receive the closing handle
        // nor open a competing SQLite connection.
        expect(MobileDatabase.getSharedMobileDatabaseSync()).toBeNull();
        expect(openDatabaseSync).toHaveBeenCalledTimes(1);

        resolveClose();
        yield* Fiber.join(closingFiber);

        // Once closeAsync settles, a fresh handle can be opened cleanly.
        expect(MobileDatabase.getSharedMobileDatabaseSync()).toBe(secondDb);
        expect(openDatabaseSync).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect("reads server-config synchronously when getFirstSync is available", () =>
    Effect.gen(function* () {
      const { DatabaseSync } = yield* Effect.promise(() => import("node:sqlite"));
      const sqlite = new DatabaseSync(":memory:");
      sqlite.exec(`PRAGMA user_version = ${MobileDatabase.MOBILE_DATABASE_SCHEMA_VERSION}`);
      sqlite.exec(`
        CREATE TABLE client_cache (
          environment_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          cache_key TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (environment_id, kind, cache_key)
        ) WITHOUT ROWID;
      `);
      const getFirstSync = vi.fn((sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).get(...args),
      );
      const getFirstAsync = vi.fn(async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).get(...args),
      );
      openDatabaseSync.mockReturnValueOnce({
        execSync: (sql: string) => sqlite.exec(sql),
        getFirstSync,
        runSync: (sql: string, ...args: Array<string | number>) => sqlite.prepare(sql).run(...args),
        withTransactionSync: (task: () => void) => task(),
        runAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).run(...args),
        getFirstAsync,
        getAllAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).all(...args),
        closeAsync: async () => sqlite.close(),
      });

      const database = yield* MobileDatabase.make;
      yield* database.saveCache(environmentId, "server-config", "snapshot", 1, '{"ok":true}');
      yield* database.saveCache(environmentId, "shell", "snapshot", 1, '{"threads":[]}');
      getFirstSync.mockClear();
      getFirstAsync.mockClear();

      expect(yield* database.loadCache(environmentId, "server-config", "snapshot")).toEqual(
        Option.some('{"ok":true}'),
      );
      expect(getFirstSync).toHaveBeenCalledTimes(1);
      expect(getFirstAsync).toHaveBeenCalledTimes(0);

      // Under non-iOS runtimes, shell stays async to avoid stalling non-iOS first paint.
      expect(yield* database.loadCache(environmentId, "shell", "snapshot")).toEqual(
        Option.some('{"threads":[]}'),
      );
      expect(getFirstAsync).toHaveBeenCalledTimes(1);
    }),
  );
});
