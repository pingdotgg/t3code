import { describe, expect, it } from "@effect/vitest";
import { TokenStore } from "@t3tools/client-runtime/authorization";
import { RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  putRemoteDpopTokenIfUnchanged,
  putRemoteDpopTokenInCatalog,
  removeConnectionFromCatalog,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

import * as SecureStore from "expo-secure-store";

import { CONNECTION_CATALOG_KEY, readSecureItem, startLaunchReads } from "../lib/launchReads";
import { LEGACY_CONNECTIONS_KEY, make } from "./catalog-store";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";

function makeStorage(initial: Readonly<Record<string, string>>) {
  const values = new Map(Object.entries(initial));
  const deleted: Array<string> = [];
  const storage = MobileSecureStorage.MobileSecureStorage.of({
    getItem: (key) => Effect.sync(() => values.get(key) ?? null),
    setItem: (key, value) =>
      Effect.sync(() => {
        memory.writes += 1;
        values.set(key, value);
      }),
    removeItem: (key) =>
      Effect.sync(() => {
        deleted.push(key);
        values.delete(key);
      }),
  });
  const memory = { deleted, storage, values, writes: 0 };
  return memory;
}

describe("launch reads", () => {
  const read = vi.mocked(SecureStore.getItemAsync);

  it("answer the first read of a key, and none after it", async () => {
    read.mockResolvedValue("at launch");
    startLaunchReads();
    read.mockResolvedValue("saved since");

    expect(await readSecureItem(CONNECTION_CATALOG_KEY)).toBe("at launch");
    expect(await readSecureItem(CONNECTION_CATALOG_KEY)).toBe("saved since");
  });

  it("do not count while the device is locked", async () => {
    for (const locked of [() => Promise.reject(new Error("locked")), () => Promise.resolve(null)]) {
      read.mockImplementation(locked);
      startLaunchReads();
      read.mockResolvedValue("unlocked");
      expect(await readSecureItem(CONNECTION_CATALOG_KEY)).toBe("unlocked");
    }
  });
});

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

  const machines = ["a", "b", "c"].map((name) => EnvironmentId.make(`environment-${name}`));
  const renewedToken = (environmentId: EnvironmentId) =>
    new TokenStore.RemoteDpopAccessToken({
      environmentId,
      accountId: "account-1",
      label: environmentId,
      endpoint: {
        httpBaseUrl: `https://${environmentId}.example.test`,
        wsBaseUrl: `wss://${environmentId}.example.test`,
        providerKind: "cloudflare_tunnel",
      },
      accessToken: `renewed-${environmentId}`,
      expiresAtEpochMs: 1,
      dpopThumbprint: "thumbprint",
    });

  /** A store with three T3 Connect machines, whose saves each wait for `beforeSave`. */
  const openStore = Effect.fn(function* (
    beforeSave: () => Effect.Effect<void, MobileSecureStorage.MobileSecureStorageError>,
  ) {
    const memory = makeStorage({});
    const saves: Array<string> = [];
    const listeners = new Set<(state: string) => void>();
    let current = "active";
    const appState = {
      current: () => current,
      onChange: (listener: (state: string) => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    const scope = yield* Scope.make();
    const catalog = yield* make(appState).pipe(
      Effect.provideService(MobileSecureStorage.MobileSecureStorage, {
        ...memory.storage,
        setItem: (key, value) =>
          Effect.suspend(beforeSave).pipe(
            Effect.andThen(memory.storage.setItem(key, value)),
            Effect.tap(() => Effect.sync(() => saves.push(value))),
          ),
      }),
      Scope.provide(scope),
    );
    yield* catalog.update((document) => ({
      ...document,
      targets: machines.map(
        (environmentId) => new RelayConnectionTarget({ environmentId, label: environmentId }),
      ),
    }));
    saves.length = 0;
    return {
      catalog,
      saves,
      listeners,
      close: Scope.close(scope, Exit.void),
      moveApp: (state: string) => {
        current = state;
        for (const listener of listeners) listener(state);
      },
      renew: (environmentId: EnvironmentId) =>
        catalog.updateSoon((document) =>
          putRemoteDpopTokenInCatalog(document, renewedToken(environmentId)),
        ),
    };
  });

  it.effect("saves credentials renewed together once, without holding up their readers", () =>
    Effect.gen(function* () {
      const store = yield* openStore(() => Effect.void);
      for (const environmentId of machines) yield* store.renew(environmentId);
      expect((yield* store.catalog.read).remoteDpopTokens).toHaveLength(3);
      expect(store.saves).toHaveLength(0);
      yield* TestClock.adjust("1 second");
      expect(store.saves).toHaveLength(1);
      for (const environmentId of machines) {
        expect(store.saves[0]).toContain(`renewed-${environmentId}`);
      }

      // The system can end a closed app, and the clock stands still in one on Android.
      yield* store.renew(machines[0]!).pipe(Effect.andThen(Effect.yieldNow));
      store.moveApp("background");
      yield* TestClock.adjust(0);
      expect(store.saves).toHaveLength(2);
      yield* store.close;
      expect(store.saves).toHaveLength(2);
    }),
  );

  it.effect("batches what changes during a save into the next one", () =>
    Effect.gen(function* () {
      let slow = false;
      const store = yield* openStore(() => (slow ? Effect.sleep("200 millis") : Effect.void));
      slow = true;
      yield* store.renew(machines[0]!);
      yield* TestClock.adjust("1100 millis");
      yield* store.renew(machines[1]!);
      yield* TestClock.adjust("600 millis");
      yield* store.renew(machines[2]!);
      expect(store.saves).toHaveLength(1);
      yield* TestClock.adjust("10 seconds");
      expect(store.saves).toHaveLength(2);
      expect(store.saves[1]).toContain("renewed-environment-c");
      yield* store.close;
    }),
  );

  it.effect("saves what is left when the store closes", () =>
    Effect.gen(function* () {
      const store = yield* openStore(() => Effect.void);
      yield* store.renew(machines[0]!);
      yield* store.close;
      expect(store.saves).toHaveLength(1);
      expect(store.saves[0]).toContain("renewed-environment-a");
    }),
  );

  it.effect("a delayed save never brings back an account that signed out meanwhile", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      let slow = false;
      const store = yield* openStore(() =>
        slow
          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      );
      yield* store.renew(machines[0]!);
      slow = true;
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(started);

      // The sign-out waits for the save under way, and then saves after it.
      const removal = yield* store.catalog
        .update((document) =>
          machines.reduce(
            (next, environmentId) => removeConnectionFromCatalog(next, environmentId),
            document,
          ),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Effect.yieldNow;
      // An exchange that began before the sign-out ends after it.
      yield* store.renew(machines[1]!);
      expect(removal.pollUnsafe()).toEqual(Exit.void);
      yield* TestClock.adjust("1 minute");
      yield* store.close;
      expect(store.saves).toHaveLength(2);
      expect(store.saves.at(-1)).not.toContain("renewed-");
      expect((yield* store.catalog.read).remoteDpopTokens).toEqual([]);
    }),
  );

  it.effect("tries a failed save again when the app moves or a timer ends", () =>
    Effect.gen(function* () {
      let locked = false;
      const store = yield* openStore(() =>
        locked
          ? Effect.fail(
              new MobileSecureStorage.MobileSecureStorageError({
                operation: "write",
                key: CONNECTION_CATALOG_KEY,
                cause: "locked",
              }),
            )
          : Effect.void,
      );
      locked = true;
      yield* store.renew(machines[0]!);
      yield* TestClock.adjust("1 second");
      expect(store.saves).toHaveLength(0);
      expect((yield* store.catalog.read).remoteDpopTokens).toHaveLength(1);

      // Coming back unlocks the Keychain.
      locked = false;
      store.moveApp("active");
      yield* TestClock.adjust(0);
      expect(store.saves).toHaveLength(1);
      expect(store.saves[0]).toContain("renewed-environment-a");
      expect(store.listeners.size).toBe(0);

      // Without a move of the app, or another change, a timer saves it.
      locked = true;
      yield* store.renew(machines[1]!);
      yield* TestClock.adjust("20 seconds");
      expect(store.saves).toHaveLength(1);
      locked = false;
      yield* TestClock.adjust("1 minute");
      expect(store.saves).toHaveLength(2);
      expect(store.saves[1]).toContain("renewed-environment-b");

      // A saved catalog is not saved again.
      store.moveApp("background");
      yield* TestClock.adjust("10 minutes");
      yield* store.close;
      expect(store.saves).toHaveLength(2);
    }),
  );

  it.effect("keeps a token it could not save itself, so that nobody else has to", () =>
    Effect.gen(function* () {
      let locked = false;
      const store = yield* openStore(() =>
        locked
          ? Effect.fail(
              new MobileSecureStorage.MobileSecureStorageError({
                operation: "write",
                key: CONNECTION_CATALOG_KEY,
                cause: "locked",
              }),
            )
          : Effect.void,
      );
      locked = true;
      // Neither save fails its caller, which would keep and repeat a token of its own.
      yield* store.renew(machines[0]!);
      yield* TestClock.adjust("1 second");
      const newer = new TokenStore.RemoteDpopAccessToken({
        ...renewedToken(machines[0]!),
        accessToken: "newer",
      });
      const putIfUnchanged = putRemoteDpopTokenIfUnchanged(store.catalog.updateSoon);
      expect(yield* putIfUnchanged(newer, "not-this-one")).toBe(false);
      expect(yield* putIfUnchanged(newer, `renewed-${machines[0]}`)).toBe(true);
      expect((yield* store.catalog.read).remoteDpopTokens).toMatchObject([
        { accessToken: "newer" },
      ]);
      expect(store.saves).toHaveLength(0);

      locked = false;
      store.moveApp("active");
      yield* TestClock.adjust("1 second");
      expect(store.saves.at(-1)).toContain("newer");
      yield* store.close;
    }),
  );

  it.effect("writes nothing for a token that is no longer expected or has no machine", () =>
    Effect.gen(function* () {
      const memory = makeStorage({});
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );
      const environmentId = EnvironmentId.make("env-1");
      const token = (accessToken: string) =>
        new TokenStore.RemoteDpopAccessToken({
          environmentId,
          label: "Box",
          endpoint: {
            httpBaseUrl: "https://box.example.test",
            wsBaseUrl: "wss://box.example.test",
            providerKind: "cloudflare_tunnel",
          },
          accessToken,
          expiresAtEpochMs: 1,
          dpopThumbprint: "thumbprint",
        });
      const put = putRemoteDpopTokenIfUnchanged(catalog.update);
      const savedToken = Effect.map(
        catalog.read,
        (document) => document.remoteDpopTokens[0]?.accessToken,
      );

      expect(yield* put(token("no-machine"), undefined)).toBe(false);
      expect(memory.writes).toBe(0);
      yield* catalog.update((document) => ({
        ...document,
        targets: [new RelayConnectionTarget({ environmentId, label: "Box" })],
      }));
      expect(yield* put(token("first"), undefined)).toBe(true);
      expect(memory.writes).toBe(2);
      expect(yield* put(token("late"), undefined)).toBe(false);
      expect(yield* put(token("late"), "another")).toBe(false);
      expect(memory.writes).toBe(2);
      expect(yield* savedToken).toBe("first");
    }),
  );
});
