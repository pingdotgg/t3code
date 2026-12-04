import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { afterEach, vi } from "vite-plus/test";

const openDatabaseSync = vi.hoisted(() => vi.fn());
vi.mock("expo-sqlite", () => ({ openDatabaseSync }));
vi.mock("expo-secure-store", () => ({
  getItem: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

import {
  clearBootSnapshot,
  flushBootSnapshotSync,
  readBootSnapshotSync,
  resetBootSnapshotMemoryCacheForTests,
  updateBootSnapshot,
} from "./boot-snapshot";
import { resetSharedMobileDatabaseForTests } from "./mobile-database";
import * as MobileDatabase from "./mobile-database-service";
import * as MobilePreferences from "./mobile-preferences";
import * as MobileSecureStorage from "./mobile-secure-storage";

afterEach(() => {
  resetBootSnapshotMemoryCacheForTests();
  resetSharedMobileDatabaseForTests();
  openDatabaseSync.mockReset();
});

function makeTestStores() {
  const secureValues = new Map<string, string>();
  const getItem = vi.fn((key: string) => Effect.sync(() => secureValues.get(key) ?? null));
  const setItem = vi.fn((key: string, value: string) =>
    Effect.sync(() => {
      secureValues.set(key, value);
    }),
  );
  const removeItem = vi.fn((key: string) =>
    Effect.sync(() => {
      secureValues.delete(key);
    }),
  );

  let dbAvailable = true;
  let dbPayload: MobileDatabase.StoredPreferencesJson | null = null;
  const loadPreferencesJson = vi.fn(() =>
    Effect.suspend(() =>
      dbAvailable
        ? Effect.succeed(Option.fromNullishOr(dbPayload))
        : Effect.fail(
            new MobileDatabase.MobileDatabaseError({
              operation: "load-preferences",
              cause: new Error("sqlite locked"),
            }),
          ),
    ),
  );
  const savePreferencesJson = vi.fn((payload: string, updatedAt: number) =>
    Effect.suspend(() => {
      if (!dbAvailable) {
        return Effect.fail(
          new MobileDatabase.MobileDatabaseError({
            operation: "save-preferences",
            cause: new Error("sqlite locked"),
          }),
        );
      }
      dbPayload = { payload, updatedAt };
      return Effect.void;
    }),
  );

  const dbService = MobileDatabase.MobileDatabase.of({
    loadCache: () => Effect.succeedNone,
    listCache: () => Effect.succeed([]),
    saveCache: () => Effect.void,
    removeCache: () => Effect.void,
    clearCacheKind: () => Effect.void,
    clearEnvironmentCache: () => Effect.void,
    clearAllCaches: Effect.void,
    inspectCaches: Effect.succeed([]),
    loadPreferencesJson: Effect.suspend(loadPreferencesJson),
    savePreferencesJson,
  });

  const secureService = MobileSecureStorage.MobileSecureStorage.of({
    getItem,
    setItem,
    removeItem,
  });

  const layer = MobilePreferences.layer.pipe(
    Layer.provide(
      Layer.merge(
        Layer.succeed(MobileDatabase.MobileDatabase, dbService),
        Layer.succeed(MobileSecureStorage.MobileSecureStorage, secureService),
      ),
    ),
  );

  return {
    layer,
    getItem,
    setItem,
    removeItem,
    secureValues,
    loadPreferencesJson,
    savePreferencesJson,
    setDbAvailable: (available: boolean) => {
      dbAvailable = available;
    },
    setDbPreferences: (prefs: MobilePreferences.Preferences, updatedAt = 100) => {
      dbPayload = { payload: JSON.stringify(prefs), updatedAt };
    },
    getDbPreferences: () =>
      dbPayload ? (JSON.parse(dbPayload.payload) as MobilePreferences.Preferences) : null,
  };
}

describe("mobile preferences store", () => {
  it.effect("skips the Keychain fallback lookup when SQLite returns valid preferences", () =>
    Effect.gen(function* () {
      const env = makeTestStores();
      env.setDbPreferences({ themeMode: "dark", baseFontSize: 17, language: "ja" });

      const store = yield* MobilePreferences.MobilePreferencesStore.pipe(Effect.provide(env.layer));
      const first = yield* store.load;
      const second = yield* store.load;

      expect(first).toEqual({ themeMode: "dark", baseFontSize: 17, language: "ja" });
      expect(second).toEqual(first);
      expect(env.loadPreferencesJson).toHaveBeenCalledTimes(1);
      // Keychain fallback must not be touched when SQLite succeeded.
      expect(env.getItem).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "recovers newer Keychain fallback preferences via reconcileFallback without blocking boot load",
    () =>
      Effect.gen(function* () {
        const env = makeTestStores();
        env.setDbPreferences({ themeMode: "light", baseFontSize: 16 }, 100);
        env.secureValues.set(
          "t3code.preferences.fallback",
          JSON.stringify({
            payload: JSON.stringify({ themeMode: "dark", baseFontSize: 20 }),
            updatedAt: 200,
          }),
        );

        const store = yield* MobilePreferences.MobilePreferencesStore.pipe(
          Effect.provide(env.layer),
        );

        // Cold-boot load reads SQLite immediately without touching Keychain.
        expect(yield* store.load).toEqual({ themeMode: "light", baseFontSize: 16 });
        expect(env.getItem).not.toHaveBeenCalled();

        // Post-splash reconciliation writes the newer fallback back to SQLite, refreshes cache, and clears Keychain.
        const reconciled = yield* store.reconcileFallback;
        expect(reconciled).toEqual(Option.some({ themeMode: "dark", baseFontSize: 20 }));
        expect(yield* store.load).toEqual({ themeMode: "dark", baseFontSize: 20 });
        expect(env.getDbPreferences()).toEqual({ themeMode: "dark", baseFontSize: 20 });
        expect(env.secureValues.has("t3code.preferences.fallback")).toBe(false);
        expect(readBootSnapshotSync()?.preferences?.themeMode).toBe("dark");
      }),
  );

  it.effect(
    "drops a stale Keychain fallback during reconcileFallback without overwriting SQLite",
    () =>
      Effect.gen(function* () {
        const env = makeTestStores();
        env.setDbPreferences({ themeMode: "dark", baseFontSize: 21 }, 300);
        env.secureValues.set(
          "t3code.preferences.fallback",
          JSON.stringify({
            payload: JSON.stringify({ themeMode: "light", baseFontSize: 15 }),
            updatedAt: 200,
          }),
        );

        const store = yield* MobilePreferences.MobilePreferencesStore.pipe(
          Effect.provide(env.layer),
        );
        expect(yield* store.load).toEqual({ themeMode: "dark", baseFontSize: 21 });

        const reconciled = yield* store.reconcileFallback;
        expect(reconciled).toEqual(Option.none());
        expect(env.getDbPreferences()).toEqual({ themeMode: "dark", baseFontSize: 21 });
        expect(env.secureValues.has("t3code.preferences.fallback")).toBe(false);
      }),
  );

  it.effect(
    "does not cache a degraded empty read when the first SQLite query fails, so a later savePatch preserves saved preferences",
    () =>
      Effect.gen(function* () {
        const env = makeTestStores();
        env.setDbPreferences({ themeMode: "dark", language: "de", baseFontSize: 18 });
        env.setDbAvailable(false);

        const store = yield* MobilePreferences.MobilePreferencesStore.pipe(
          Effect.provide(env.layer),
        );

        // First read fails SQLite -> returns degraded empty preferences without caching them.
        const degraded = yield* store.load;
        expect(degraded).toEqual({});

        // SQLite recovers before the user changes another setting.
        env.setDbAvailable(true);
        const updated = yield* store.savePatch({ codeWordBreak: true });

        expect(updated).toEqual({
          themeMode: "dark",
          language: "de",
          baseFontSize: 18,
          codeWordBreak: true,
        });
        expect(env.getDbPreferences()).toEqual({
          themeMode: "dark",
          language: "de",
          baseFontSize: 18,
          codeWordBreak: true,
        });
        expect(env.loadPreferencesJson).toHaveBeenCalledTimes(2);
      }),
  );

  it("reads initial Frame-0 preferences synchronously from boot snapshot", () => {
    clearBootSnapshot();
    updateBootSnapshot({
      preferences: {
        themeMode: "dark",
        themeIds: { light: "t3-code", dark: "material-you" },
        fontId: "dm-sans",
        baseFontSize: 19,
        language: "es",
        shelfPreferences: { workingShelfEnabled: false, threadListSettledShelfExpanded: true },
      },
    });
    flushBootSnapshotSync();

    expect(MobilePreferences.readInitialPreferencesSync()).toEqual({
      themeMode: "dark",
      lightThemeId: "t3-code",
      darkThemeId: "material-you",
      fontId: "dm-sans",
      baseFontSize: 19,
      language: "es",
      workingShelfEnabled: false,
      threadListSettledShelfExpanded: true,
    });
    expect(readBootSnapshotSync()?.preferences?.language).toBe("es");
  });

  it("strips removed-environment threadsDraft selections alongside threads, pullRequests, and issues", () => {
    const stripped = MobilePreferences.stripWorkspaceSelectionsForEnvironment(
      {
        threads: { environmentId: "env-removed", threadId: "t-1" },
        threadsDraft: {
          key: "draft-1",
          params: { draft: { environmentId: ["env-removed"], projectId: "p-1" } },
        },
        settings: "SettingsEnvironments",
      },
      "env-removed",
    );
    expect(stripped.changed).toBe(true);
    expect(stripped.next).toEqual({ settings: "SettingsEnvironments" });

    const kept = MobilePreferences.stripWorkspaceSelectionsForEnvironment(
      {
        threadsDraft: {
          key: "draft-2",
          params: { draft: { environmentId: "env-kept", projectId: "p-2" } },
        },
      },
      "env-removed",
    );
    expect(kept.changed).toBe(false);
    expect(kept.next.threadsDraft?.key).toBe("draft-2");
  });
});
