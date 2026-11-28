import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionTransientError,
  DpopConnectionCredential,
  PrimaryConnectionTarget,
  SshConnectionProfile,
  SshConnectionRegistration,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  ConnectionCatalogDocument,
  Persistence,
  registerConnectionInCatalog,
  removeConnectionFromCatalog,
} from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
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

const bearerEnvironmentId = EnvironmentId.make("bearer");
const bearerRegistration = new BearerConnectionRegistration({
  target: new BearerConnectionTarget({
    environmentId: bearerEnvironmentId,
    label: "Bearer",
    connectionId: "bearer-connection",
  }),
  profile: new BearerConnectionProfile({
    connectionId: "bearer-connection",
    environmentId: bearerEnvironmentId,
    label: "Bearer",
    httpBaseUrl: "https://bearer.example/",
    wsBaseUrl: "wss://bearer.example/",
  }),
  credential: new DpopConnectionCredential({ accessToken: "issued", expiresAtEpochMs: 0 }),
});
const sshEnvironmentId = EnvironmentId.make("ssh");
const sshRegistration = new SshConnectionRegistration({
  target: new SshConnectionTarget({
    environmentId: sshEnvironmentId,
    label: "SSH",
    connectionId: "ssh-connection",
  }),
  profile: new SshConnectionProfile({
    connectionId: "ssh-connection",
    environmentId: sshEnvironmentId,
    label: "SSH",
    target: {
      alias: "development",
      hostname: "development.example.test",
      username: "developer",
      port: 22,
    },
  }),
  credential: new BearerConnectionCredential({ token: "paired" }),
});
const renewedDpop = new DpopConnectionCredential({ accessToken: "renewed", expiresAtEpochMs: 1 });
const renewedBearer = new BearerConnectionCredential({ token: "renewed" });
const renewedCredentials = [
  { kind: "DPoP", credential: renewedDpop },
  { kind: "bearer", credential: renewedBearer },
];

/** One stored catalog that several store instances (tabs) read and write. */
function sharedCatalog(initial: ConnectionCatalogDocument) {
  let raw = encodeCatalog(initial);
  return {
    backend: {
      read: Effect.sync(() => raw),
      write: (next: string) =>
        Effect.sync(() => {
          raw = next;
        }),
    },
    persisted: () => decodeCatalog(raw),
  };
}

/** Delivers synchronously, so a test decides exactly when another tab hears of a write. */
class TestBroadcastChannel {
  static readonly open = new Set<TestBroadcastChannel>();
  onmessage: (() => void) | null = null;
  constructor(readonly name: string) {
    TestBroadcastChannel.open.add(this);
  }
  postMessage() {
    for (const channel of TestBroadcastChannel.open) {
      if (channel !== this && channel.name === this.name) channel.onmessage?.();
    }
  }
  close() {
    TestBroadcastChannel.open.delete(this);
  }
}

describe("ConnectionStorage.makeCatalogStore across tabs", () => {
  it.effect.each(renewedCredentials)(
    "a stale tab's $kind write does not bring back a removed environment",
    ({ credential }) =>
      Effect.gen(function* () {
        const shared = sharedCatalog(registerConnectionInCatalog(emptyCatalog, bearerRegistration));
        const removing = yield* ConnectionStorage.makeCatalogStore(shared.backend);
        const renewing = yield* ConnectionStorage.makeCatalogStore(shared.backend);
        expect((yield* renewing.read).targets).toHaveLength(1);

        yield* removing.update((document) =>
          removeConnectionFromCatalog(document, bearerEnvironmentId),
        );
        yield* renewing.update((document) =>
          ConnectionStorage.putRegisteredCredentialInCatalog(
            document,
            bearerRegistration.target.connectionId,
            credential,
          ),
        );

        const persisted = shared.persisted();
        expect(persisted.targets).toEqual([]);
        expect(persisted.profiles).toEqual([]);
        expect(persisted.credentials).toEqual([]);
      }),
  );

  it.effect.each([
    { kind: "bearer", registration: bearerRegistration, credential: renewedDpop },
    { kind: "SSH", registration: sshRegistration, credential: renewedBearer },
  ])(
    "stores a credential for a $kind connection that is still registered",
    ({ registration, credential }) =>
      Effect.gen(function* () {
        const shared = sharedCatalog(registerConnectionInCatalog(emptyCatalog, registration));
        const store = yield* ConnectionStorage.makeCatalogStore(shared.backend);

        yield* store.update((document) =>
          ConnectionStorage.putRegisteredCredentialInCatalog(
            document,
            registration.target.connectionId,
            credential,
          ),
        );

        expect(shared.persisted().credentials).toEqual([
          { connectionId: registration.target.connectionId, credential },
        ]);
      }),
  );

  it.effect.each(renewedCredentials)(
    "an unguarded put stores a $kind credential that has no catalog target",
    ({ credential }) =>
      Effect.gen(function* () {
        const shared = sharedCatalog(emptyCatalog);
        const store = yield* ConnectionStorage.makeCatalogStore(shared.backend);

        yield* store.update((document) =>
          ConnectionStorage.putCredentialInCatalog(document, "desktop-local:secondary", credential),
        );

        expect(shared.persisted().credentials).toEqual([
          { connectionId: "desktop-local:secondary", credential },
        ]);
      }),
  );

  it.effect("an update waits for another tab's update before reading", () =>
    Effect.gen(function* () {
      const shared = sharedCatalog(emptyCatalog);
      const releaseFirstRead = yield* Deferred.make<void>();
      const first = yield* ConnectionStorage.makeCatalogStore({
        ...shared.backend,
        read: shared.backend.read.pipe(Effect.tap(() => Deferred.await(releaseFirstRead))),
      });
      const second = yield* ConnectionStorage.makeCatalogStore(shared.backend);
      const disable = (environmentId: string) => (document: ConnectionCatalogDocument) => ({
        ...document,
        disabledEnvironmentIds: [
          ...document.disabledEnvironmentIds,
          EnvironmentId.make(environmentId),
        ],
      });

      const firstUpdate = yield* first
        .update(disable("first"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      const secondUpdate = yield* second
        .update(disable("second"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(releaseFirstRead, undefined);
      yield* Fiber.join(firstUpdate);
      yield* Fiber.join(secondUpdate);

      expect(shared.persisted().disabledEnvironmentIds).toEqual(["first", "second"]);
    }),
  );

  it.effect("cached reads follow another tab's writes, even one that lands mid-read", () =>
    Effect.gen(function* () {
      vi.stubGlobal("BroadcastChannel", TestBroadcastChannel);
      const shared = sharedCatalog(registerConnectionInCatalog(emptyCatalog, bearerRegistration));
      const releaseRead = yield* Deferred.make<void>();
      let gated = true;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const writer = yield* ConnectionStorage.makeCatalogStore(shared.backend);
          const viewer = yield* ConnectionStorage.makeCatalogStore({
            ...shared.backend,
            read: shared.backend.read.pipe(
              Effect.tap(() => (gated ? Deferred.await(releaseRead) : Effect.void)),
            ),
          });

          const racedRead = yield* viewer.read.pipe(Effect.forkChild({ startImmediately: true }));
          yield* writer.update((document) =>
            removeConnectionFromCatalog(document, bearerEnvironmentId),
          );
          gated = false;
          yield* Deferred.succeed(releaseRead, undefined);
          yield* Fiber.join(racedRead);
          expect((yield* viewer.read).targets).toEqual([]);

          yield* writer.update((document) =>
            registerConnectionInCatalog(document, bearerRegistration),
          );
          expect((yield* viewer.read).targets).toHaveLength(1);
        }),
      );

      expect(TestBroadcastChannel.open.size).toBe(0);
    }),
  );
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

const fixedHandle = (database: IDBDatabase) => ({
  get: Effect.succeed(database),
  invalidate: () => Effect.void,
});

describe("ConnectionStorage.makeCatalogBackend", () => {
  it.effect("fails IndexedDB writes whose commit aborts", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const transaction = Object.assign(new EventTarget(), {
        error: null as DOMException | null,
        objectStore: () => ({
          put: () => {
            // A failed commit aborts the transaction without an "error" event.
            queueMicrotask(() => {
              transaction.error = new DOMException("Quota exceeded", "QuotaExceededError");
              transaction.dispatchEvent(new Event("abort"));
            });
          },
        }),
      });
      const backend = ConnectionStorage.makeCatalogBackend(
        fixedHandle({ transaction: () => transaction } as unknown as IDBDatabase),
      );

      const error = yield* backend.write("{}").pipe(Effect.flip);

      expect(error.message).toContain("QuotaExceededError");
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

describe("IndexedDB connection closed without a close event", () => {
  it.effect("reopens and retries the failing operation once", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const closing = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => {
          // Chromium force-closed this connection; this tab never saw "close".
          throw new DOMException("The database connection is closing.", "InvalidStateError");
        },
      }) as unknown as IDBDatabase;
      const fresh = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => ({
          objectStore: () => ({
            get: () => {
              const request = Object.assign(new EventTarget(), { result: undefined, error: null });
              queueMicrotask(() => request.dispatchEvent(new Event("success")));
              return request;
            },
          }),
        }),
      }) as unknown as IDBDatabase;
      const databases = [closing, fresh];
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
        const loaded = yield* cache.loadThread(EnvironmentId.make("env"), ThreadId.make("thread"));
        expect(Option.isNone(loaded)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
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
