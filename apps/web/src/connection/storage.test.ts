import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ConnectionCatalogDocument, Persistence } from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as ConnectionStorage from "./storage";

const emptyCatalog = {
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
  pinnedEnvironmentIds: [],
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

  it.effect("a write keeps what another tab stored after this tab last read", () =>
    Effect.gen(function* () {
      let stored = encodeCatalog(emptyCatalog);
      const backend = {
        read: Effect.sync(() => stored),
        write: (raw: string) => Effect.sync(() => void (stored = raw)),
      };
      const first = yield* ConnectionStorage.makeCatalogStore(backend);
      const second = yield* ConnectionStorage.makeCatalogStore(backend);
      yield* second.read;
      const removed = EnvironmentId.make("removed");

      yield* first.update((document) => ({ ...document, removedEnvironmentIds: [removed] }));
      yield* second.update((document) => ({ ...document, disabledEnvironmentIds: [removed] }));

      expect(decodeCatalog(stored)).toMatchObject({
        disabledEnvironmentIds: [removed],
        removedEnvironmentIds: [removed],
      });
      expect((yield* first.read).disabledEnvironmentIds).toEqual([]);
      expect((yield* first.readStored).disabledEnvironmentIds).toEqual([removed]);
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

describe("IndexedDB thread cache bounds", () => {
  it.effect("prunes oldest cached threads once row cap is exceeded", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const rows = new Map<string, unknown>();
      const makeRequest = <T>(value: T) => {
        const request = Object.assign(new EventTarget(), { result: value, error: null });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      };
      const database = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => {
          const tx = Object.assign(new EventTarget(), { error: null });
          let pending = 0;
          const runOp = (fn: () => void) => {
            pending += 1;
            queueMicrotask(() => {
              fn();
              pending -= 1;
              if (pending === 0) queueMicrotask(() => tx.dispatchEvent(new Event("complete")));
            });
          };
          const store = {
            indexNames: { contains: (name: string) => name === "environment-updated" },
            get: (key: string) => {
              const req = Object.assign(new EventTarget(), { result: rows.get(key), error: null });
              runOp(() => req.dispatchEvent(new Event("success")));
              return req;
            },
            put: (value: unknown, key: string) => {
              rows.set(key, value);
              const req = Object.assign(new EventTarget(), { result: key, error: null });
              runOp(() => req.dispatchEvent(new Event("success")));
              return req;
            },
            delete: (key: string) => {
              rows.delete(key);
              const req = Object.assign(new EventTarget(), { result: undefined, error: null });
              runOp(() => req.dispatchEvent(new Event("success")));
              return req;
            },
            index: () => ({
              openKeyCursor: (_range: unknown, direction: string) => {
                const entries = [...rows.entries()]
                  .filter(
                    (
                      entry,
                    ): entry is [
                      string,
                      { environmentId: string; updatedAt: number; bytes: number },
                    ] =>
                      typeof entry[1] === "object" &&
                      entry[1] !== null &&
                      "environmentId" in entry[1] &&
                      "updatedAt" in entry[1] &&
                      "bytes" in entry[1],
                  )
                  .sort((a, b) =>
                    direction === "prev"
                      ? b[1].updatedAt - a[1].updatedAt
                      : a[1].updatedAt - b[1].updatedAt,
                  );
                let cursorIndex = 0;
                const req = Object.assign(new EventTarget(), {
                  result: null as unknown,
                  error: null,
                });
                const emit = () => {
                  runOp(() => {
                    if (cursorIndex >= entries.length) {
                      req.result = null;
                    } else {
                      const [primaryKey, record] = entries[cursorIndex++]!;
                      req.result = {
                        primaryKey,
                        key: [record.environmentId, record.updatedAt, record.bytes],
                        continue: emit,
                      };
                    }
                    req.dispatchEvent(new Event("success"));
                  });
                };
                emit();
                return req;
              },
            }),
          };
          return Object.assign(tx, { objectStore: () => store });
        },
      }) as unknown as IDBDatabase;
      vi.stubGlobal("IDBKeyRange", {
        bound: (lower: unknown, upper: unknown) => ({ lower, upper }),
      });
      vi.stubGlobal("indexedDB", {
        open: () => makeRequest(database),
      });

      const environmentId = EnvironmentId.make("env-prune");
      const totalSaved = ConnectionStorage.THREAD_CACHE_MAX_ROWS + 40;
      for (let i = 0; i < totalSaved; i += 1) {
        rows.set(`${environmentId}:thread-${i}`, {
          environmentId,
          head: `{"snapshot":{"snapshotSequence":${i}}}`,
          gzip: new Uint8Array(1024),
          updatedAt: 1_000_000 + i,
          bytes: 1024,
        });
      }
      // Force the next save to trigger a prune walk
      rows.set(`${environmentId}:\u0000batch`, { rows: 16, bytes: 2 * 1024 * 1024 });

      yield* TestClock.setTime(ConnectionStorage.THREAD_CACHE_MAX_AGE_MS + 10_000);
      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        // Use a valid gzipped payload + TestClock past TTL so corrupt-cache recovery cannot mask a broken expiry guard.
        const { gzipSync } = yield* Effect.promise(() => import("node:zlib"));
        const threadId = ThreadId.make("expired-thread");
        const validPayload = JSON.stringify({
          environmentId,
          threadId,
          snapshot: {
            snapshotSequence: 1,
            updatedAt: "2026-12-23T00:00:00.000Z",
            thread: { id: threadId },
          },
        });
        const validGzip = new Uint8Array(gzipSync(Buffer.from(validPayload)));
        const key = `${environmentId}:${threadId}`;
        rows.set(key, {
          environmentId,
          head: "{}",
          gzip: validGzip,
          updatedAt: 1,
          bytes: validGzip.byteLength + 2,
        });
        expect(Option.isNone(yield* cache.loadThread(environmentId, threadId))).toBe(true);
        // Expired entries are skipped directly (not deleted by corrupt-cache recovery).
        expect(rows.has(key)).toBe(true);
      }).pipe(Effect.provide(ConnectionStorage.layer));

      // Trigger an actual saveThreadOnConnection write and verify oldest threads are evicted
      const now = 1_766_000_000_000;
      for (let i = 0; i < totalSaved; i += 1) {
        rows.set(`${environmentId}:thread-${i}`, {
          environmentId,
          head: `{"snapshot":{"snapshotSequence":${i}}}`,
          gzip: new Uint8Array(1024),
          updatedAt: now - (totalSaved - i) * 1_000,
          bytes: 1024,
        });
      }
      rows.set(`${environmentId}:\u0000batch`, { rows: 16, bytes: 2 * 1024 * 1024 });
      yield* ConnectionStorage.saveThreadOnConnection(
        database,
        environmentId,
        `${environmentId}:thread-newest`,
        { head: '{"snapshot":{"snapshotSequence":999}}', gzip: new Uint8Array(1024) },
        now,
      );
      const remainingThreadKeys = [...rows.keys()].filter(
        (k) => k.startsWith(`${environmentId}:`) && !k.endsWith("\u0000batch"),
      );
      expect(remainingThreadKeys.length).toBeLessThanOrEqual(
        ConnectionStorage.THREAD_CACHE_MAX_ROWS,
      );
      expect(rows.has(`${environmentId}:thread-newest`)).toBe(true);
      expect(rows.has(`${environmentId}:thread-0`)).toBe(false);
    }),
  );
});
