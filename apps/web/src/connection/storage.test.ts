import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  ConnectionCatalogDocument,
  Persistence,
  type SuspendedThreadTriage,
} from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as ConnectionStorage from "./storage";
import { makeBrowserHoldLock } from "./threadTriageOutboxStore";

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

describe("browser triage outbox hold lock", () => {
  const makeHold = (token: string, suspendedAt: DateTime.Utc): SuspendedThreadTriage => ({
    token,
    suspendedAt,
    entry: {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      commandId: CommandId.make("cmd-1"),
      action: { type: "settle" },
      queuedAt: suspendedAt,
      seen: "seen",
    },
  });

  const makeMockStorage = () => {
    const values = new Map<string, string>();
    const storage: Storage = {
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
    return { storage, values };
  };

  it.effect("returns a retry delay while another tab owns the Web Lock and 0 once released", () =>
    Effect.gen(function* () {
      let locked = true;
      vi.stubGlobal("navigator", {
        locks: {
          request: async (
            _name: string,
            _options: LockOptions,
            callback: (lock: Lock | null) => unknown,
          ) => callback(locked ? null : ({ name: "hold", mode: "exclusive" } as Lock)),
        },
      });
      const hold = makeHold("tok-web-lock", DateTime.makeUnsafe("2026-12-01T12:00:00.000Z"));
      const holdLock = makeBrowserHoldLock();

      expect(yield* holdLock.isHeld(hold)).toBe(true);
      expect(yield* holdLock.nextRecheckDelayMs!(hold)).toBe(2_000);

      locked = false;
      expect(yield* holdLock.isHeld(hold)).toBe(false);
      expect(yield* holdLock.nextRecheckDelayMs!(hold)).toBe(0);
    }),
  );

  it.effect(
    "keeps a background-throttled fallback hold alive via cross-tab probe and releases immediately on unload",
    () =>
      Effect.gen(function* () {
        let currentNow = Date.parse("2026-12-01T12:00:00.000Z");
        vi.spyOn(Date, "now").mockImplementation(() => currentNow);
        yield* TestClock.setTime(currentNow);

        const { storage, values } = makeMockStorage();
        const channels = new Set<EventTarget>();
        class FakeBroadcastChannel extends EventTarget {
          readonly name: string;
          constructor(name: string) {
            super();
            this.name = name;
            channels.add(this);
          }
          postMessage(data: unknown) {
            for (const peer of channels) {
              if (peer !== this) {
                peer.dispatchEvent(new MessageEvent("message", { data }));
              }
            }
          }
          close() {
            channels.delete(this);
          }
        }
        const mockWindow = Object.assign(new EventTarget(), { localStorage: storage });
        const mockDocument = new EventTarget();
        vi.stubGlobal("window", mockWindow);
        vi.stubGlobal("document", mockDocument);
        vi.stubGlobal("navigator", {});
        vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

        const owner = makeBrowserHoldLock();
        const observer = makeBrowserHoldLock();
        const token = "tok-fallback-probe";
        const hold = makeHold(token, DateTime.makeUnsafe(currentNow));

        const release = yield* owner.acquire(token);
        yield* Effect.addFinalizer(() => Effect.sync(release));
        // Simulate extreme background throttling where the lease expires without a heartbeat tick.
        currentNow += 200_000;
        yield* TestClock.setTime(currentNow);

        // Observer probes live tabs; owner answers and renews the fallback lease.
        expect(yield* observer.isHeld(hold)).toBe(true);
        expect(yield* observer.nextRecheckDelayMs!(hold)).toBeGreaterThan(100_000);

        // Unloading the owning tab marks the fallback lease unloaded so observer recovers at once.
        mockWindow.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
        expect(yield* observer.isHeld(hold)).toBe(false);
        expect(yield* observer.nextRecheckDelayMs!(hold)).toBe(0);

        // Dead owner without unload signal expires once probe times out.
        release();
        const deadHold = makeHold("tok-dead", DateTime.makeUnsafe(currentNow - 200_000));
        const deadCheck = yield* Effect.forkChild(observer.isHeld(deadHold), {
          startImmediately: true,
        });
        yield* TestClock.adjust("300 millis");
        expect(yield* Fiber.join(deadCheck)).toBe(false);

        observer.cleanup?.(token);
        expect(values.has(`t3code:thread-triage-hold-lease:${token}`)).toBe(false);
      }),
  );
});
