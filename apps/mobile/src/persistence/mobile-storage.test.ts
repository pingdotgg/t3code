import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { beforeEach, vi } from "vite-plus/test";

const { values, getItemAsync, setItemAsync, uuidv4 } = vi.hoisted(() => {
  const values = new Map<string, string>();
  return {
    values,
    getItemAsync: vi.fn(async (key: string) => {
      const value = values.get(key) ?? null;
      await Promise.resolve();
      return value;
    }),
    setItemAsync: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
    uuidv4: vi.fn(),
  };
});

vi.mock("expo-secure-store", () => ({
  getItemAsync,
  setItemAsync,
  deleteItemAsync: async (key: string) => {
    values.delete(key);
  },
}));
vi.mock("expo-crypto", () => ({ randomUUID: uuidv4 }));

import "../lib/uuid";

import * as MobileDatabase from "./mobile-database";
import * as MobilePreferences from "./mobile-preferences";
import * as MobileSecureStorage from "./mobile-secure-storage";
import * as MobileStorage from "./mobile-storage";

const deviceIdKey = "t3code.agent-awareness.device-id";
const isDatabaseError = Schema.is(MobileDatabase.MobileDatabaseError);
const makeStorage = MobileStorage.make().pipe(Effect.provide(MobileSecureStorage.layer));

beforeEach(() => {
  values.clear();
  getItemAsync.mockClear();
  setItemAsync.mockClear();
  uuidv4.mockReset();
  let generated = 0;
  uuidv4.mockImplementation(() => `generated-device-${++generated}`);
});

describe("mobile device identity", () => {
  it.effect("concurrent first-use callers share one persisted device identity", () =>
    Effect.gen(function* () {
      const storage = yield* makeStorage;
      const deviceIds = yield* Effect.all(
        [storage.loadOrCreateAgentAwarenessDeviceId, storage.loadOrCreateAgentAwarenessDeviceId],
        { concurrency: "unbounded" },
      );

      expect(deviceIds).toEqual(["generated-device-1", "generated-device-1"]);
      expect(yield* storage.loadAgentAwarenessDeviceId).toBe(deviceIds[0]);
      expect(values.get(deviceIdKey)).toBe(deviceIds[0]);
      expect(uuidv4).toHaveBeenCalledTimes(1);
      expect(setItemAsync).toHaveBeenCalledTimes(1);
    }),
  );

  // regression: #18837 serialize initial device identity creation
  it.effect("reuses an existing device identity without generating or writing", () =>
    Effect.gen(function* () {
      values.set(deviceIdKey, "existing-device");
      const storage = yield* makeStorage;

      expect(yield* storage.loadOrCreateAgentAwarenessDeviceId).toBe("existing-device");
      expect(uuidv4).not.toHaveBeenCalled();
      expect(setItemAsync).not.toHaveBeenCalled();
    }),
  );
});

describe("mobile telemetry preferences", () => {
  const fallbackKey = "t3code.preferences.fallback";
  const full = JSON.stringify({
    telemetryTier: "full",
    telemetryTierUpdatedAt: "2026-12-08T00:00:00.000Z",
  });

  const preferences = (payload?: string | MobileDatabase.MobileDatabaseError) => {
    let row = typeof payload === "string" ? { payload, updatedAt: 10 } : undefined;
    const database = Layer.succeed(MobileDatabase.MobileDatabase, {
      loadCache: () => Effect.succeedNone,
      listCache: () => Effect.succeed([]),
      saveCache: () => Effect.void,
      removeCache: () => Effect.void,
      clearCacheKind: () => Effect.void,
      clearEnvironmentCache: () => Effect.void,
      clearAllCaches: Effect.void,
      inspectCaches: Effect.succeed([]),
      loadPreferencesJson: isDatabaseError(payload)
        ? Effect.fail(payload)
        : Effect.sync(() => Option.fromUndefinedOr(row)),
      savePreferencesJson: (payload, updatedAt) =>
        Effect.sync(() => {
          row = { payload, updatedAt };
        }),
    });
    return MobilePreferences.MobilePreferencesStore.pipe(
      Effect.provide(
        MobilePreferences.layer.pipe(
          Layer.provide(Layer.merge(database, MobileSecureStorage.layer)),
        ),
      ),
    );
  };

  it.effect("distinguishes a missing preference from an unreadable opt-out", () =>
    Effect.gen(function* () {
      const first = yield* preferences();
      expect((yield* first.load).telemetryTier).toBeUndefined();
      const saved = yield* preferences(full);
      expect((yield* saved.load).telemetryTier).toBe("full");
      const blank = yield* preferences(" ");
      expect(yield* blank.load).toEqual({ telemetryTier: "off" });
    }),
  );

  it.effect("never replaces a possible opt-out with Full from the other store", () =>
    Effect.gen(function* () {
      const unavailable = yield* preferences(
        new MobileDatabase.MobileDatabaseError({ operation: "open", cause: "disk" }),
      );
      expect(yield* unavailable.load).toEqual({ telemetryTier: "off" });
      values.set(fallbackKey, JSON.stringify({ payload: full, updatedAt: 5 }));
      expect(yield* unavailable.load).toEqual({ telemetryTier: "off" });

      const saved = yield* preferences(full);
      getItemAsync.mockRejectedValueOnce(new Error("locked"));
      expect(yield* saved.load).toEqual({ telemetryTier: "off" });
      values.set(fallbackKey, "{broken");
      expect(yield* saved.load).toEqual({ telemetryTier: "off" });
      expect(values.get(fallbackKey)).toBe("{broken");
    }),
  );

  it.effect("keeps Off on disk after an unrelated save with an unreadable database row", () =>
    Effect.gen(function* () {
      values.set(fallbackKey, JSON.stringify({ payload: full, updatedAt: 5 }));
      const store = yield* preferences("{broken");
      expect(yield* store.load).toEqual({ telemetryTier: "off" });
      yield* store.savePatch({ codeWordBreak: true });
      expect(yield* store.load).toEqual({ telemetryTier: "off", codeWordBreak: true });
    }),
  );
});
