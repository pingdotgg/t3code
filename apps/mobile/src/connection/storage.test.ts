import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

import {
  CONNECTION_CATALOG_KEY,
  LEGACY_CONNECTIONS_KEY,
  make,
  UNREADABLE_CATALOG_ENTRIES_KEY,
} from "./catalog-store";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";

function makeStorage(initial: Readonly<Record<string, string>>) {
  const values = new Map(Object.entries(initial));
  const deleted: Array<string> = [];
  const storage = MobileSecureStorage.MobileSecureStorage.of({
    getItem: (key) => Effect.sync(() => values.get(key) ?? null),
    setItem: (key, value) =>
      Effect.sync(() => {
        values.set(key, value);
      }),
    removeItem: (key) =>
      Effect.sync(() => {
        deleted.push(key);
        values.delete(key);
      }),
  });
  return { deleted, storage, values };
}

describe("mobile connection catalog storage", () => {
  it.effect("falls back to valid legacy data when the current catalog is corrupt", () =>
    Effect.gen(function* () {
      const memory = makeStorage({
        [CONNECTION_CATALOG_KEY]: "{not-json",
        [LEGACY_CONNECTIONS_KEY]: JSON.stringify({
          connections: [
            {
              environmentId: "legacy-environment",
              environmentLabel: "Legacy",
              pairingUrl: "https://legacy.example.test/pair",
              displayUrl: "https://legacy.example.test",
              httpBaseUrl: "https://legacy.example.test",
              wsBaseUrl: "wss://legacy.example.test",
              bearerToken: "legacy-token",
              authenticationMethod: "bearer",
            },
          ],
        }),
      });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );

      expect((yield* catalog.read).targets).toHaveLength(1);
      expect(memory.deleted).toEqual([CONNECTION_CATALOG_KEY, LEGACY_CONNECTIONS_KEY]);

      yield* catalog.update((document) => document);
      expect(memory.values.has(CONNECTION_CATALOG_KEY)).toBe(true);
      expect(memory.values.has(LEGACY_CONNECTIONS_KEY)).toBe(false);
    }),
  );

  it.effect("sets aside an unreadable entry and keeps the readable environments", () =>
    Effect.gen(function* () {
      const target = { _tag: "RelayConnectionTarget", environmentId: "one", label: "one" };
      const unknown = { ...target, _tag: "UnknownConnectionTarget", environmentId: "two" };
      const stored = JSON.stringify({
        schemaVersion: 1,
        targets: [target, unknown],
        profiles: [],
        credentials: [],
        remoteDpopTokens: [],
      });
      const earlier = '{"targets":["earlier"]}';
      const memory = makeStorage({
        [CONNECTION_CATALOG_KEY]: stored,
        [UNREADABLE_CATALOG_ENTRIES_KEY]: earlier,
      });
      let failSetAside = true;
      const storage = MobileSecureStorage.MobileSecureStorage.of({
        ...memory.storage,
        setItem: (key, value) =>
          failSetAside && key === UNREADABLE_CATALOG_ENTRIES_KEY
            ? Effect.fail(
                new MobileSecureStorage.MobileSecureStorageError({
                  operation: "write",
                  key,
                  cause: "locked",
                }),
              )
            : memory.storage.setItem(key, value),
      });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, storage),
      );

      expect((yield* catalog.read).targets).toMatchObject([target]);
      yield* Effect.flip(catalog.update((document) => document));
      expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBe(stored);

      failSetAside = false;
      yield* catalog.update((document) => document);
      yield* catalog.update((document) => document);
      expect((yield* catalog.read).targets).toMatchObject([target]);
      expect(memory.deleted).toEqual([]);
      expect(memory.values.get(UNREADABLE_CATALOG_ENTRIES_KEY)).toBe(
        `${earlier}\n${JSON.stringify({ targets: [unknown] })}`,
      );
    }),
  );
});
