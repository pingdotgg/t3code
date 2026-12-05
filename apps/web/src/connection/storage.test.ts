import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { ConnectionCatalogDocument, Persistence } from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterEach, vi } from "vite-plus/test";

import * as ConnectionStorage from "./storage";

const emptyCatalog = {
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
} as const;
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(ConnectionCatalogDocument));
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConnectionStorage.makeCatalogStore", () => {
  it.effect("quarantines malformed catalogs and starts from an empty document", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const quarantined: string[] = [];
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed("{not-json"),
        write: (raw) => Effect.sync(() => writes.push(raw)),
        quarantine: (raw) => Effect.sync(() => quarantined.push(raw)),
      });

      expect(yield* store.read).toEqual(emptyCatalog);
      expect(quarantined).toEqual(["{not-json"]);
      expect(writes).toHaveLength(1);
      expect(decodeCatalog(writes[0]!)).toEqual(emptyCatalog);
    }),
  );

  it.effect("does not hide catalog read failures", () =>
    Effect.gen(function* () {
      const failure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "permission denied",
      });
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.fail(failure),
        write: () => Effect.void,
      });

      expect(yield* Effect.flip(store.read)).toBe(failure);
    }),
  );
});

describe("IndexedDB connection recovery", () => {
  it.effect("reopens after a forced close and finalizes the current connection", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const makeDatabase = () =>
        Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: () => ({
            objectStore: () => ({
              get: () => {
                const request = Object.assign(new EventTarget(), {
                  result: undefined,
                  error: null,
                });
                queueMicrotask(() => request.dispatchEvent(new Event("success")));
                return request;
              },
            }),
          }),
        }) as unknown as IDBDatabase;
      const first = makeDatabase();
      const second = makeDatabase();
      const databases = [first, second];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const environmentId = EnvironmentId.make("env");
        const threadId = ThreadId.make("thread");
        expect(Option.isNone(yield* cache.loadThread(environmentId, threadId))).toBe(true);
        expect(open).toHaveBeenCalledTimes(1);

        first.dispatchEvent(new Event("close"));
        const recovered = yield* Effect.all(
          [cache.loadThread(environmentId, threadId), cache.loadThread(environmentId, threadId)],
          { concurrency: 2 },
        );
        expect(recovered.every(Option.isNone)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect(
    "conditional discard keeps a newer save written before corrupt-entry cleanup runs",
    () =>
      Effect.gen(function* () {
        vi.stubGlobal("window", {});
        const stores = new Map<string, Map<string, string>>([
          ["shell", new Map()],
          ["thread", new Map()],
        ]);
        const environmentId = EnvironmentId.make("env-race");
        const threadId = ThreadId.make("thread-race");
        const threadKey = `${environmentId}:${threadId}`;
        stores.get("shell")!.set(environmentId, "{corrupt-shell");
        stores.get("thread")!.set(threadKey, "{corrupt-thread");

        let replaceOnNextReadwrite = true;
        const deletedKeys: Array<string> = [];
        const database = Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: (storeName: string, mode: IDBTransactionMode) => {
            const tx = Object.assign(new EventTarget(), { error: null });
            const map = stores.get(storeName)!;
            return Object.assign(tx, {
              objectStore: () => ({
                get: (key: string) => {
                  // Simulate another tab replacing the corrupt entry before cleanup commits.
                  if (mode === "readwrite" && replaceOnNextReadwrite) {
                    map.set(key, '{"newer":"valid-replacement"}');
                  }
                  const request = Object.assign(new EventTarget(), {
                    result: map.get(key),
                    error: null,
                  });
                  queueMicrotask(() => {
                    request.dispatchEvent(new Event("success"));
                    if (mode === "readwrite") {
                      queueMicrotask(() => tx.dispatchEvent(new Event("complete")));
                    }
                  });
                  return request;
                },
                delete: (key: string) => {
                  deletedKeys.push(`${storeName}:${key}`);
                  map.delete(key);
                },
              }),
            });
          },
        }) as unknown as IDBDatabase;
        vi.stubGlobal("indexedDB", {
          open: () => {
            const request = Object.assign(new EventTarget(), { result: database, error: null });
            queueMicrotask(() => request.dispatchEvent(new Event("success")));
            return request;
          },
        });

        yield* Effect.gen(function* () {
          const cache = yield* Persistence.EnvironmentCacheStore;
          expect(Option.isNone(yield* cache.loadShell(environmentId))).toBe(true);
          expect(Option.isNone(yield* cache.loadThread(environmentId, threadId))).toBe(true);
          expect(deletedKeys).toEqual([]);
          expect(stores.get("shell")!.get(environmentId)).toBe('{"newer":"valid-replacement"}');
          expect(stores.get("thread")!.get(threadKey)).toBe('{"newer":"valid-replacement"}');

          // Unchanged corrupt entries are still discarded once.
          replaceOnNextReadwrite = false;
          stores.get("shell")!.set(environmentId, "{still-corrupt");
          stores.get("thread")!.set(threadKey, "{still-corrupt");
          expect(Option.isNone(yield* cache.loadShell(environmentId))).toBe(true);
          expect(Option.isNone(yield* cache.loadThread(environmentId, threadId))).toBe(true);
          expect(deletedKeys).toEqual([`shell:${environmentId}`, `thread:${threadKey}`]);
          expect(stores.get("shell")!.has(environmentId)).toBe(false);
          expect(stores.get("thread")!.has(threadKey)).toBe(false);
        }).pipe(Effect.provide(ConnectionStorage.layer));
      }),
  );
});

describe("browser GitHub routing permissions", () => {
  it.effect("revokes across runtimes before storage events and resists stale catalog writes", () =>
    Effect.gen(function* () {
      const values = new Map<string, string>();
      const localStorage: Storage = {
        get length() {
          return values.size;
        },
        key: (index) => [...values.keys()][index] ?? null,
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
        removeItem: (key) => {
          values.delete(key);
        },
        clear: () => {
          values.clear();
        },
      };
      const firstBrowser = Object.assign(new EventTarget(), { localStorage });
      const secondBrowser = Object.assign(new EventTarget(), { localStorage });
      const first = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser);
      const second = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(secondBrowser);
      const entry = {
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("first"),
          label: "First",
          httpBaseUrl: "http://localhost:3000",
          wsBaseUrl: "ws://localhost:3000",
        }),
        profile: Option.none(),
        enabled: true,
      };
      const other = {
        ...entry,
        target: new PrimaryConnectionTarget({
          ...entry.target,
          environmentId: EnvironmentId.make("second"),
        }),
      };
      expect(yield* first.get(entry)).toBe("off");
      yield* first.set(entry, "read-write");
      expect(yield* second.get(entry)).toBe("read-write");
      const oldPermissions = Option.getOrThrow(yield* Stream.runHead(first.changes));
      const staleCatalog = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed(
          encodeCatalog({ ...emptyCatalog, githubRoutingPermissions: oldPermissions }),
        ),
        write: () => Effect.void,
      });
      yield* staleCatalog.read;
      const listening = yield* Deferred.make<void>();
      const revoked = yield* Deferred.make<void>();
      yield* second.changes.pipe(
        Stream.runForEach((permissions) =>
          Deferred.succeed(permissions.length > 0 ? listening : revoked, undefined),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(listening);

      yield* first.set(entry, "off");
      expect(yield* second.get(entry)).toBe("off");
      secondBrowser.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      yield* Deferred.await(revoked);
      yield* second.set(other, "read");
      yield* staleCatalog.update((document) => ({ ...document, accountId: "updated" }));
      expect(yield* second.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      expect(
        yield* ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser).get(entry),
      ).toBe("off");

      yield* first.set(entry, "read-write");
      yield* second.forget(entry.target.environmentId);
      expect(yield* first.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      vi.spyOn(localStorage, "setItem").mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
      expect(yield* first.set(entry, "read-write").pipe(Effect.flip)).toBeInstanceOf(
        ConnectionTransientError,
      );
      expect(yield* second.get(entry)).toBe("off");
    }),
  );
});
