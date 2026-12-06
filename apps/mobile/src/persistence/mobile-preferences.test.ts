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

import { resetBootSnapshotMemoryCacheForTests } from "./boot-snapshot";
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
    secureValues,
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
  const fallbackKey = "t3code.preferences.fallback";
  const inDatabase = { themeMode: "light", baseFontSize: 16 } as const;
  const inKeychain = { themeMode: "dark", baseFontSize: 20 } as const;

  it.effect.each([
    { name: "applies a newer", databaseUpdatedAt: 100, expected: inKeychain },
    { name: "drops an older", databaseUpdatedAt: 300, expected: inDatabase },
  ])("$name Keychain fallback when it reconciles", ({ databaseUpdatedAt, expected }) =>
    Effect.gen(function* () {
      const env = makeTestStores();
      env.setDbPreferences(inDatabase, databaseUpdatedAt);
      env.secureValues.set(
        fallbackKey,
        JSON.stringify({ payload: JSON.stringify(inKeychain), updatedAt: 200 }),
      );
      const store = yield* MobilePreferences.MobilePreferencesStore.pipe(Effect.provide(env.layer));
      expect(yield* store.load).toEqual(inDatabase);

      yield* store.reconcileFallback;

      expect(yield* store.load).toEqual(expected);
      expect(env.getDbPreferences()).toEqual(expected);
      expect(env.secureValues.has(fallbackKey)).toBe(false);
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
      }),
  );
});
