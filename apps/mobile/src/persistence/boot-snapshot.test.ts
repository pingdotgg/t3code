import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const openDatabaseSync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseSync }));

import * as MobileDatabase from "./mobile-database";
import {
  BOOT_SNAPSHOT_SCHEMA_VERSION,
  clearBootSnapshot,
  clearBootSnapshotEnvironment,
  flushBootSnapshotSync,
  readBootSnapshotSync,
  resetBootSnapshotMemoryCacheForTests,
  updateBootSnapshot,
} from "./boot-snapshot";

async function mountSqliteDatabase() {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");
  const runSync = vi.fn((sql: string, ...args: Array<string | number>) =>
    sqlite.prepare(sql).run(...args),
  );
  openDatabaseSync.mockReturnValue({
    execSync: (sql: string) => sqlite.exec(sql),
    getFirstSync: (sql: string, ...args: Array<string | number>) =>
      sqlite.prepare(sql).get(...args),
    runSync,
    withTransactionSync: (task: () => void) => {
      sqlite.exec("BEGIN");
      task();
      sqlite.exec("COMMIT");
    },
    closeSync: () => sqlite.close(),
  });
  MobileDatabase.getSharedMobileDatabaseSync();
  const storeRow = (schemaVersion: number, payload: string) => {
    resetBootSnapshotMemoryCacheForTests();
    sqlite
      .prepare(
        "INSERT OR REPLACE INTO client_boot_snapshot (singleton, schema_version, payload, updated_at) VALUES (1, ?, ?, 1)",
      )
      .run(schemaVersion, payload);
  };
  return { sqlite, runSync, storeRow };
}

beforeEach(() => {
  // Updates arm a debounced write; the tests flush by hand.
  vi.useFakeTimers();
  resetBootSnapshotMemoryCacheForTests();
  MobileDatabase.resetSharedMobileDatabaseForTests();
  openDatabaseSync.mockReset();
});

afterEach(() => {
  resetBootSnapshotMemoryCacheForTests();
  MobileDatabase.resetSharedMobileDatabaseForTests();
  vi.useRealTimers();
});

describe("client_boot_snapshot", () => {
  it("applies nothing from a corrupt or mismatched row, and drops malformed nested fields", async () => {
    const { storeRow } = await mountSqliteDatabase();

    storeRow(BOOT_SNAPSHOT_SCHEMA_VERSION + 1, JSON.stringify({ hasQueuedOutbox: true }));
    expect(readBootSnapshotSync()).toBeNull();

    storeRow(BOOT_SNAPSHOT_SCHEMA_VERSION, "{not-json");
    expect(readBootSnapshotSync()).toBeNull();

    storeRow(
      BOOT_SNAPSHOT_SCHEMA_VERSION,
      JSON.stringify({
        preferences: {
          themeMode: "dark",
          workspaceSelections: { threads: { environmentId: "env-a" }, settings: "appearance" },
        },
        syncCursors: null,
        lastConnectedRoutes: { "env-a": "route-1", bad: 42 },
      }),
    );
    const parsed = readBootSnapshotSync();
    expect(parsed?.preferences?.themeMode).toBe("dark");
    expect(parsed?.preferences?.workspaceSelections).toEqual({ settings: "appearance" });
    expect(parsed?.syncCursors).toBeUndefined();
    expect(parsed?.lastConnectedRoutes).toEqual({ "env-a": "route-1" });
  });

  it("scrubs a removed environment from every part of the snapshot and writes it at once", async () => {
    const { runSync } = await mountSqliteDatabase();
    const row = (environmentId: string) => ({
      environmentId,
      threadId: `t-${environmentId}`,
      title: "Thread",
    });

    updateBootSnapshot({
      syncCursors: { "env-removed": { shellSequence: 10 }, "env-kept": { shellSequence: 20 } },
      lastConnectedRoutes: { "env-removed": "route-1", "env-kept": "route-2" },
      preferences: {
        workspaceSelections: {
          threads: { environmentId: "env-removed", threadId: "t-removed" },
          threadsDraft: {
            key: "draft-removed",
            params: { draft: { environmentId: "env-removed", projectId: "p-removed" } },
          },
          pullRequests: {
            environmentId: "env-kept",
            projectId: "p-kept",
            repository: "pingdotgg/t3code",
            number: 42,
          },
        },
      },
      homeFirstScreen: {
        rows: [row("env-removed"), row("env-kept")],
        shells: [{ environmentId: "env-removed" }, { environmentId: "env-kept" }],
        projects: [{ environmentId: "env-removed" }, { environmentId: "env-kept" }],
        settlementEnvironmentIds: ["env-removed", "env-kept"],
      },
      activeThreadTail: { environmentId: "env-removed", threadId: "t-removed" },
    });
    flushBootSnapshotSync();
    expect(runSync).toHaveBeenCalledTimes(1);

    clearBootSnapshotEnvironment("env-removed");
    expect(runSync).toHaveBeenCalledTimes(2);

    resetBootSnapshotMemoryCacheForTests();
    const stored = readBootSnapshotSync();
    expect(JSON.stringify(stored)).not.toContain("removed");
    expect(stored?.syncCursors).toEqual({ "env-kept": { shellSequence: 20 } });
    expect(stored?.lastConnectedRoutes).toEqual({ "env-kept": "route-2" });
    expect(stored?.preferences?.workspaceSelections?.pullRequests?.environmentId).toBe("env-kept");
    expect(stored?.homeFirstScreen?.rows).toEqual([row("env-kept")]);
  });

  it("retains dirty state and retries flush when an earlier SQLite write fails", async () => {
    const { runSync } = await mountSqliteDatabase();
    let shouldFail = true;
    const originalImpl = runSync.getMockImplementation()!;
    runSync.mockImplementation((sql: string, ...args: Array<string | number>) => {
      if (shouldFail) {
        throw new Error("SQLITE_BUSY");
      }
      return originalImpl(sql, ...args);
    });

    updateBootSnapshot({ hasQueuedOutbox: true });
    flushBootSnapshotSync();
    expect(runSync).toHaveBeenCalledTimes(1);

    // Next flush must retry because the previous write failed and kept dirty = true.
    shouldFail = false;
    flushBootSnapshotSync();
    expect(runSync).toHaveBeenCalledTimes(2);

    resetBootSnapshotMemoryCacheForTests();
    expect(readBootSnapshotSync()?.hasQueuedOutbox).toBe(true);
  });

  it("retries a failed SQLite delete on the next flushBootSnapshotSync", async () => {
    const { sqlite, runSync } = await mountSqliteDatabase();
    updateBootSnapshot({ hasQueuedOutbox: true });
    flushBootSnapshotSync();
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM client_boot_snapshot").get()).toEqual({
      count: 1,
    });

    let failDelete = true;
    const originalRun = runSync.getMockImplementation()!;
    runSync.mockImplementation((sql: string, ...args: Array<string | number>) => {
      if (failDelete && sql.includes("DELETE FROM client_boot_snapshot")) {
        throw new Error("SQLITE_BUSY");
      }
      return originalRun(sql, ...args);
    });

    clearBootSnapshot();
    expect(readBootSnapshotSync()).toBeNull();
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM client_boot_snapshot").get()).toEqual({
      count: 1,
    });

    // Next flush retries the pending DELETE once SQLite recovers.
    failDelete = false;
    flushBootSnapshotSync();
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM client_boot_snapshot").get()).toEqual({
      count: 0,
    });
  });
});
