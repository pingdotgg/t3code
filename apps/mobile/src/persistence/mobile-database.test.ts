import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

const openDatabaseSync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseSync }));

import * as MobileDatabase from "./mobile-database";

describe("offline pull request cache", () => {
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
      getFirstSync: (sql: string) => sqlite.prepare(sql).get(),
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

  it.effect("creates the schema once and skips it while the version is current", () =>
    Effect.gen(function* () {
      const fresh = yield* Effect.promise(() => sqliteDatabase(0));
      yield* MobileDatabase.make;
      expect(fresh.execSync.mock.calls.some(([sql]) => sql.includes("CREATE TABLE"))).toBe(true);
      expect(fresh.sqlite.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });

      const current = yield* Effect.promise(() => sqliteDatabase(1));
      yield* MobileDatabase.make;
      expect(current.execSync.mock.calls.some(([sql]) => sql.includes("CREATE TABLE"))).toBe(false);
    }),
  );
});
