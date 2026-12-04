import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const openDatabaseSync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseSync }));

import { ORCHESTRATION_CACHE_SCHEMA_VERSION } from "@t3tools/client-runtime/platform";
import * as MobileDatabase from "./mobile-database";
import {
  clearThreadRowHeightCache,
  configureThreadRowHeightPersistence,
  getCachedThreadRowHeight,
  recordThreadRowHeight,
} from "../features/threads/thread-row-height-cache";
import {
  BOOT_SNAPSHOT_SCHEMA_VERSION,
  clearBootSnapshot,
  clearBootSnapshotEnvironment,
  flushBootSnapshotSync,
  installBootSnapshotAppStateFlush,
  measuredRowHeightsKey,
  readBootSnapshotSync,
  resetBootSnapshotMemoryCacheForTests,
  updateBootSnapshot,
} from "./boot-snapshot";

async function mountSqliteDatabase() {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");
  const getFirstSync = vi.fn((sql: string, ...args: Array<string | number>) =>
    sqlite.prepare(sql).get(...args),
  );
  const runSync = vi.fn((sql: string, ...args: Array<string | number>) =>
    sqlite.prepare(sql).run(...args),
  );
  const database = {
    execSync: (sql: string) => sqlite.exec(sql),
    getFirstSync,
    runSync,
    withTransactionSync: (task: () => void) => {
      sqlite.exec("BEGIN");
      task();
      sqlite.exec("COMMIT");
    },
    closeSync: () => sqlite.close(),
  };
  openDatabaseSync.mockReturnValue(database);
  return { sqlite, getFirstSync, runSync };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetBootSnapshotMemoryCacheForTests();
  MobileDatabase.resetSharedMobileDatabaseForTests();
  openDatabaseSync.mockReset();
});

afterEach(() => {
  configureThreadRowHeightPersistence(null);
  clearThreadRowHeightCache();
  resetBootSnapshotMemoryCacheForTests();
  MobileDatabase.resetSharedMobileDatabaseForTests();
  vi.useRealTimers();
});

describe("client_boot_snapshot", () => {
  it("reads once via getFirstSync, caches in memory, and fails safe on corrupt or mismatched rows", async () => {
    const { sqlite, getFirstSync } = await mountSqliteDatabase();

    // Empty table -> null, cached after first read.
    expect(readBootSnapshotSync()).toBeNull();
    const readsAfterEmpty = getFirstSync.mock.calls.filter(([sql]) =>
      sql.includes("client_boot_snapshot"),
    ).length;
    expect(readsAfterEmpty).toBe(1);
    expect(readBootSnapshotSync()).toBeNull();
    expect(
      getFirstSync.mock.calls.filter(([sql]) => sql.includes("client_boot_snapshot")).length,
    ).toBe(1);

    // Schema mismatch -> null.
    resetBootSnapshotMemoryCacheForTests();
    sqlite
      .prepare(
        "INSERT OR REPLACE INTO client_boot_snapshot (singleton, schema_version, payload, updated_at) VALUES (1, ?, ?, ?)",
      )
      .run(BOOT_SNAPSHOT_SCHEMA_VERSION + 1, JSON.stringify({ hasQueuedOutbox: true }), 1);
    expect(readBootSnapshotSync()).toBeNull();

    // Corrupt JSON -> null.
    resetBootSnapshotMemoryCacheForTests();
    sqlite
      .prepare(
        "INSERT OR REPLACE INTO client_boot_snapshot (singleton, schema_version, payload, updated_at) VALUES (1, ?, ?, ?)",
      )
      .run(BOOT_SNAPSHOT_SCHEMA_VERSION, "{not-json", 2);
    expect(readBootSnapshotSync()).toBeNull();

    // Valid snapshot -> parsed and cached.
    resetBootSnapshotMemoryCacheForTests();
    sqlite
      .prepare(
        "INSERT OR REPLACE INTO client_boot_snapshot (singleton, schema_version, payload, updated_at) VALUES (1, ?, ?, ?)",
      )
      .run(
        BOOT_SNAPSHOT_SCHEMA_VERSION,
        JSON.stringify({
          preferences: { themeMode: "dark", language: "es" },
          hasQueuedOutbox: false,
        }),
        3,
      );
    expect(readBootSnapshotSync()).toEqual({
      preferences: { themeMode: "dark", language: "es" },
      hasQueuedOutbox: false,
    });
  });

  it("merges sections, bounds Home preview rows, writes debounced, and flushes synchronously on background", async () => {
    const { sqlite, runSync } = await mountSqliteDatabase();
    const appStateListeners = new Set<(state: string) => void>();
    const disposeAppState = installBootSnapshotAppStateFlush({
      addEventListener: (_type, listener) => {
        appStateListeners.add(listener);
        return {
          remove: () => {
            appStateListeners.delete(listener);
          },
        };
      },
    });

    updateBootSnapshot({
      preferences: {
        themeMode: "dark",
        themeIds: { light: "t3-code", dark: "material-you" },
        fontId: "dm-sans",
        baseFontSize: 16,
        language: "fr",
        shelfPreferences: { workingShelfEnabled: true },
      },
    });
    updateBootSnapshot({
      preferences: {
        workspaceSelections: {
          threads: { environmentId: "env-1", threadId: "thread-1" },
        },
      },
      syncCursors: {
        "env-1": {
          shellSequence: 42,
          origin: { epoch: 1 },
          knownProjectIdentities: "identities-hash-1",
          knownConfigDigest: "cfg-1",
          activeThreadId: "thread-1",
          threadSequence: 7,
        },
      },
      homeFirstScreen: {
        rows: Array.from({ length: 25 }, (_, i) => ({
          environmentId: "env-1",
          threadId: `thread-${i}`,
          title: `Thread ${i}`,
        })),
        shelfCounts: { working: 3, settled: 10 },
      },
      activeThreadTail: {
        environmentId: "env-1",
        threadId: "thread-1",
        measuredRowHeights: {
          [measuredRowHeightsKey("thread-1", 393.4)]: { "item-1": 84 },
        },
      },
    });

    // Not written to SQLite yet because debounce hasn't fired.
    expect(runSync).not.toHaveBeenCalled();

    // Backgrounding flushes synchronously right away.
    for (const listener of appStateListeners) listener("background");
    expect(runSync).toHaveBeenCalledTimes(1);

    // Cold reload reads the persisted merged snapshot back cleanly.
    resetBootSnapshotMemoryCacheForTests();
    const reloaded = readBootSnapshotSync();
    expect(reloaded?.preferences).toEqual({
      themeMode: "dark",
      themeIds: { light: "t3-code", dark: "material-you" },
      fontId: "dm-sans",
      baseFontSize: 16,
      language: "fr",
      shelfPreferences: { workingShelfEnabled: true },
      workspaceSelections: {
        threads: { environmentId: "env-1", threadId: "thread-1" },
      },
    });
    expect(reloaded?.syncCursors?.["env-1"]?.shellSequence).toBe(42);
    expect(reloaded?.homeFirstScreen?.rows).toHaveLength(20);
    expect(reloaded?.activeThreadTail?.measuredRowHeights?.["thread-1@393"]).toEqual({
      "item-1": 84,
    });

    // Debounced write also works on timer expiry without flushing prematurely during cold boot.
    updateBootSnapshot({ hasQueuedOutbox: true });
    expect(runSync).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_499);
    expect(runSync).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(runSync).toHaveBeenCalledTimes(2);

    // Clear removes both memory cache and SQLite row.
    clearBootSnapshot();
    expect(readBootSnapshotSync()).toBeNull();
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM client_boot_snapshot").get()).toEqual({
      count: 0,
    });

    flushBootSnapshotSync();
    disposeAppState();
  });

  it("bounds threadRowHeights to 8 buckets x 30 rows and flushes them on background", async () => {
    const { runSync } = await mountSqliteDatabase();
    const appStateListeners = new Set<(state: string) => void>();
    const disposeAppState = installBootSnapshotAppStateFlush({
      addEventListener: (_type, listener) => {
        appStateListeners.add(listener);
        return {
          remove: () => {
            appStateListeners.delete(listener);
          },
        };
      },
    });
    configureThreadRowHeightPersistence({
      read: () => readBootSnapshotSync()?.threadRowHeights ?? null,
      write: (snapshot) => updateBootSnapshot({ threadRowHeights: snapshot }),
    });

    for (let bucket = 0; bucket < 10; bucket += 1) {
      for (let row = 0; row < 35; row += 1) {
        recordThreadRowHeight(`env-1:t-${bucket}`, 780, 16, `msg-${row}`, 100 + row);
      }
    }

    // Nothing persisted yet (debounced), then backgrounding flushes thread heights into SQLite.
    expect(runSync).not.toHaveBeenCalled();
    for (const listener of appStateListeners) listener("background");
    expect(runSync).toHaveBeenCalledTimes(1);

    resetBootSnapshotMemoryCacheForTests();
    clearThreadRowHeightCache();
    configureThreadRowHeightPersistence({
      read: () => readBootSnapshotSync()?.threadRowHeights ?? null,
      write: (snapshot) => updateBootSnapshot({ threadRowHeights: snapshot }),
    });

    const reloaded = readBootSnapshotSync()?.threadRowHeights;
    expect(reloaded?.buckets).toHaveLength(8);
    expect(reloaded?.buckets[0]?.key).toBe("env-1:t-2@780@160");
    expect(reloaded?.buckets[7]?.key).toBe("env-1:t-9@780@160");
    expect(reloaded?.buckets[7]?.heights).toHaveLength(30);
    expect(getCachedThreadRowHeight("env-1:t-9", 780, 16, "msg-34")).toBe(134);
    expect(getCachedThreadRowHeight("env-1:t-9", 780, 16, "msg-0")).toBeUndefined();

    disposeAppState();
  });

  it("derives BOOT_SNAPSHOT_SCHEMA_VERSION from ORCHESTRATION_CACHE_SCHEMA_VERSION", () => {
    expect(BOOT_SNAPSHOT_SCHEMA_VERSION).toBe(ORCHESTRATION_CACHE_SCHEMA_VERSION * 100 + 1);
  });

  it("scrubs all removed-environment surfaces from boot snapshot and flushes synchronously", async () => {
    const { runSync } = await mountSqliteDatabase();

    updateBootSnapshot({
      syncCursors: {
        "env-removed": { shellSequence: 10 },
        "env-kept": { shellSequence: 20 },
      },
      lastConnectedRoutes: {
        "env-removed": "route-1",
        "env-kept": "route-2",
      },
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
        rows: [
          {
            environmentId: "env-removed",
            threadId: "t-removed",
            projectId: "p-removed",
            title: "Removed Thread",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            environmentId: "env-kept",
            threadId: "t-kept",
            projectId: "p-kept",
            title: "Kept Thread",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        shells: [
          { environmentId: "env-removed", payload: { id: "t-removed" } },
          { environmentId: "env-kept", payload: { id: "t-kept" } },
        ],
        projects: [
          { environmentId: "env-removed", payload: { id: "p-removed" } },
          { environmentId: "env-kept", payload: { id: "p-kept" } },
        ],
        shelfCounts: { working: 2, ready: 0, snoozed: 0, archived: 0 },
        settlementEnvironmentIds: ["env-removed", "env-kept"],
      },
      activeThreadTail: {
        environmentId: "env-removed",
        threadId: "t-removed",
        title: "Removed Thread",
      },
    });
    flushBootSnapshotSync();
    expect(runSync).toHaveBeenCalledTimes(1);

    // Removing env-removed scrubs every surface AND flushes to SQLite synchronously.
    clearBootSnapshotEnvironment("env-removed");
    expect(runSync).toHaveBeenCalledTimes(2);

    resetBootSnapshotMemoryCacheForTests();
    const afterFirstRemove = readBootSnapshotSync();
    expect(afterFirstRemove?.syncCursors).toEqual({ "env-kept": { shellSequence: 20 } });
    expect(afterFirstRemove?.lastConnectedRoutes).toEqual({ "env-kept": "route-2" });
    expect(afterFirstRemove?.preferences?.workspaceSelections).toEqual({
      pullRequests: {
        environmentId: "env-kept",
        projectId: "p-kept",
        repository: "pingdotgg/t3code",
        number: 42,
      },
    });
    expect(afterFirstRemove?.activeThreadTail).toBeUndefined();
    expect(afterFirstRemove?.homeFirstScreen?.rows.map((row) => row.environmentId)).toEqual([
      "env-kept",
    ]);
    expect(
      afterFirstRemove?.homeFirstScreen?.shells?.map(
        (entry) => (entry as { readonly environmentId: string }).environmentId,
      ),
    ).toEqual(["env-kept"]);
    expect(
      afterFirstRemove?.homeFirstScreen?.projects?.map(
        (entry) => (entry as { readonly environmentId: string }).environmentId,
      ),
    ).toEqual(["env-kept"]);
    expect(afterFirstRemove?.homeFirstScreen?.settlementEnvironmentIds).toEqual(["env-kept"]);
    expect(afterFirstRemove?.homeFirstScreen?.shelfCounts).toBeUndefined();

    // Removing the last remaining environment clears homeFirstScreen completely.
    clearBootSnapshotEnvironment("env-kept");
    resetBootSnapshotMemoryCacheForTests();
    const afterSecondRemove = readBootSnapshotSync();
    expect(afterSecondRemove?.homeFirstScreen).toBeUndefined();
    expect(afterSecondRemove?.preferences?.workspaceSelections).toBeUndefined();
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
});
