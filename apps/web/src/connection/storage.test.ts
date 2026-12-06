import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { ConnectionCatalogDocument, Persistence } from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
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
    "rechecks thread write tickets when an IndexedDB write or oversized removal retries",
    () =>
      Effect.gen(function* () {
        vi.stubGlobal("window", {});
        const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const environmentId = EnvironmentId.make("env");
        const threadId = ThreadId.make("thread-retry");
        const projectId = ProjectId.make("project-1");
        const providerInstanceId = ProviderInstanceId.make("codex");
        const makeSnapshot = (messageText?: string): OrchestrationV2ThreadDetailSnapshot => ({
          snapshotSequence: 1,
          projection: {
            thread: {
              id: threadId,
              projectId,
              title: "Retry thread",
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
              forkedFrom: null,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            runs: [],
            attempts: [],
            nodes: [],
            subagents: [],
            providerSessions: [],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
            messages:
              messageText === undefined
                ? []
                : [
                    {
                      id: MessageId.make("msg-large"),
                      threadId,
                      runId: null,
                      nodeId: null,
                      role: "user",
                      createdBy: "user",
                      creationSource: "web",
                      streaming: false,
                      text: messageText,
                      attachments: [],
                      createdAt: now,
                      updatedAt: now,
                    },
                  ],
            plans: [],
            turnItems: [],
            checkpointScopes: [],
            checkpoints: [],
            contextHandoffs: [],
            contextTransfers: [],
            visibleTurnItems: [],
            updatedAt: now,
          },
        });

        const secondPut = vi.fn();
        const secondDelete = vi.fn();
        let releaseSecondOpen: (() => void) | undefined;
        let secondOpenStarted: (() => void) | undefined;
        const firstDb = Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: () => {
            throw new DOMException("Connection closing", "InvalidStateError");
          },
        }) as unknown as IDBDatabase;
        const secondDb = Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: () => {
            const tx = Object.assign(new EventTarget(), { error: null });
            queueMicrotask(() => tx.dispatchEvent(new Event("complete")));
            return Object.assign(tx, {
              objectStore: () => ({
                put: secondPut,
                delete: secondDelete,
              }),
            });
          },
        }) as unknown as IDBDatabase;
        let opens = 0;
        const open = vi.fn(() => {
          opens += 1;
          const request = Object.assign(new EventTarget(), {
            result: opens === 1 ? firstDb : secondDb,
            error: null,
          });
          if (opens === 1) {
            queueMicrotask(() => request.dispatchEvent(new Event("success")));
          } else {
            releaseSecondOpen = () => request.dispatchEvent(new Event("success"));
            queueMicrotask(() => secondOpenStarted?.());
          }
          return request;
        });
        vi.stubGlobal("indexedDB", { open });

        yield* Effect.gen(function* () {
          const cache = yield* Persistence.EnvironmentCacheStore;
          const openedSecond = yield* Deferred.make<void, Persistence.ConnectionPersistenceError>();
          secondOpenStarted = () => {
            Deferred.doneUnsafe(openedSecond, Exit.void);
          };
          const saveFiber = yield* cache.saveThread(environmentId, makeSnapshot()).pipe(
            Effect.onError((cause) => Deferred.failCause(openedSecond, cause)),
            Effect.forkChild,
          );
          yield* Deferred.await(openedSecond);
          yield* cache.invalidateThreadWrites?.(environmentId, threadId) ?? Effect.void;
          releaseSecondOpen?.();
          yield* Fiber.join(saveFiber);
          expect(secondPut).not.toHaveBeenCalled();

          // Oversized removal also rechecks its ticket before opening the transaction.
          opens = 0;
          secondDb.dispatchEvent(new Event("close"));
          const openedForDelete = yield* Deferred.make<
            void,
            Persistence.ConnectionPersistenceError
          >();
          secondOpenStarted = () => {
            Deferred.doneUnsafe(openedForDelete, Exit.void);
          };
          const oversizedFiber = yield* cache
            .saveThread(environmentId, makeSnapshot("x".repeat(4_250_000)))
            .pipe(
              Effect.onError((cause) => Deferred.failCause(openedForDelete, cause)),
              Effect.forkChild,
            );
          yield* Deferred.await(openedForDelete);
          yield* cache.invalidateThreadWrites?.(environmentId, threadId) ?? Effect.void;
          releaseSecondOpen?.();
          yield* Fiber.join(oversizedFiber);
          expect(secondDelete).not.toHaveBeenCalled();
        }).pipe(Effect.provide(ConnectionStorage.layer));
      }),
  );

  it.effect("retries thread updates atomically across concurrent tabs via IndexedDB CAS", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
      const environmentId = EnvironmentId.make("env-cas");
      const threadId = ThreadId.make("thread-cas");
      const projectId = ProjectId.make("project-cas");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const cmdAId = TurnItemId.make("cas-cmd-a");
      const cmdBId = TurnItemId.make("cas-cmd-b");
      const makeCmd = (
        id: TurnItemId,
        ordinal: number,
        status: "running" | "completed",
      ): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => ({
        id,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status,
        title: null,
        startedAt: now,
        completedAt: status === "completed" ? now : null,
        updatedAt: now,
        type: "command_execution",
        input: `sleep ${ordinal}`,
        output: "",
        ...(status === "completed" ? { exitCode: 0 } : {}),
      });
      const initialSnapshot: OrchestrationV2ThreadDetailSnapshot = {
        snapshotSequence: 7,
        projection: {
          thread: {
            id: threadId,
            projectId,
            title: "CAS thread",
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          runs: [],
          attempts: [],
          nodes: [],
          subagents: [],
          providerSessions: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          messages: [],
          plans: [],
          turnItems: [makeCmd(cmdAId, 1, "running"), makeCmd(cmdBId, 2, "running")],
          checkpointScopes: [],
          checkpoints: [],
          contextHandoffs: [],
          contextTransfers: [],
          visibleTurnItems: [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: threadId,
              sourceItemId: cmdAId,
              item: makeCmd(cmdAId, 1, "running"),
            },
            {
              position: 1,
              visibility: "local",
              sourceThreadId: threadId,
              sourceItemId: cmdBId,
              item: makeCmd(cmdBId, 2, "running"),
            },
          ],
          updatedAt: now,
        },
      };

      const rows = new Map<string, unknown>();
      const tabACasPaused = yield* Deferred.make<void>();
      let releaseTabACas: (() => void) | undefined;
      let tabAReadWriteCount = 0;

      const makeDatabase = (tab: "A" | "B") =>
        Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: (_storeName: string, mode?: IDBTransactionMode) => {
            const tx = Object.assign(new EventTarget(), { error: null });
            let pendingGet = false;
            const completeTx = () => {
              queueMicrotask(() => tx.dispatchEvent(new Event("complete")));
            };
            const store = {
              get: (key: IDBValidKey) => {
                pendingGet = true;
                const request = Object.assign(new EventTarget(), {
                  result: rows.get(String(key)),
                  error: null,
                });
                const fire = () => {
                  request.result = rows.get(String(key));
                  request.dispatchEvent(new Event("success"));
                  if (mode === "readwrite") completeTx();
                };
                if (tab === "A" && mode === "readwrite" && ++tabAReadWriteCount === 1) {
                  releaseTabACas = fire;
                  Deferred.doneUnsafe(tabACasPaused, Exit.void);
                } else {
                  queueMicrotask(fire);
                }
                return request;
              },
              put: (value: unknown, key: IDBValidKey) => {
                rows.set(String(key), value);
                if (!pendingGet) completeTx();
              },
              delete: (key: IDBValidKey) => {
                rows.delete(String(key));
                if (!pendingGet) completeTx();
              },
            };
            return Object.assign(tx, { objectStore: () => store });
          },
        }) as unknown as IDBDatabase;

      let openCount = 0;
      vi.stubGlobal("indexedDB", {
        open: vi.fn(() => {
          const tab = openCount++ === 0 ? "B" : "A";
          const request = Object.assign(new EventTarget(), {
            result: makeDatabase(tab),
            error: null,
          });
          queueMicrotask(() => request.dispatchEvent(new Event("success")));
          return request;
        }),
      });

      const settle = (
        snapshot: OrchestrationV2ThreadDetailSnapshot,
        targetId: TurnItemId,
      ): OrchestrationV2ThreadDetailSnapshot => {
        const nextItems = snapshot.projection.turnItems.map((item) =>
          item.id === targetId ? { ...item, status: "completed" as const, completedAt: now } : item,
        );
        const nextVisible = snapshot.projection.visibleTurnItems.map((row) =>
          row.sourceItemId === targetId
            ? { ...row, item: { ...row.item, status: "completed" as const, completedAt: now } }
            : row,
        );
        return {
          ...snapshot,
          projection: {
            ...snapshot.projection,
            turnItems: nextItems,
            visibleTurnItems: nextVisible,
          },
        };
      };

      yield* Effect.scoped(
        Effect.gen(function* () {
          const tabBContext = yield* Layer.build(ConnectionStorage.layer);
          const tabAContext = yield* Layer.build(ConnectionStorage.layer);
          const tabB = Context.get(tabBContext, Persistence.EnvironmentCacheStore);
          const tabA = Context.get(tabAContext, Persistence.EnvironmentCacheStore);

          // Seed initial snapshot via Tab B (opens DB "B") so Tab A (opens DB "A") pauses on its first CAS write.
          yield* tabB.saveThread(environmentId, initialSnapshot);

          let tabAAttempts = 0;
          const tabAFiber = yield* tabA.updateThread!(environmentId, threadId, (current) => {
            tabAAttempts += 1;
            return Option.map(current, (snapshot) => settle(snapshot, cmdAId));
          }).pipe(Effect.forkChild);

          // Wait until Tab A has read the initial record and entered its first CAS write.
          yield* Deferred.await(tabACasPaused);

          // Tab B completes its repair of B before Tab A's CAS transaction fires.
          yield* tabB.updateThread!(environmentId, threadId, (current) =>
            Option.map(current, (snapshot) => settle(snapshot, cmdBId)),
          );

          // Release Tab A's first CAS attempt: it sees the mismatch, reloads Tab B's write, and merges A.
          releaseTabACas?.();
          yield* Fiber.join(tabAFiber);

          expect(tabAAttempts).toBe(2);
          const finalSnapshot = Option.getOrThrow(yield* tabB.loadThread(environmentId, threadId));
          expect(finalSnapshot.projection.turnItems.find((i) => i.id === cmdAId)?.status).toBe(
            "completed",
          );
          expect(finalSnapshot.projection.turnItems.find((i) => i.id === cmdBId)?.status).toBe(
            "completed",
          );

          // A malformed non-string IndexedDB object (structured-cloned on every read) must be
          // replaced in a single CAS attempt rather than retrying indefinitely.
          const corruptThreadId = ThreadId.make("thread-cas-corrupt");
          const corruptKey = `${environmentId}:${corruptThreadId}`;
          rows.set(corruptKey, { corrupted: true });
          const originalGet = rows.get.bind(rows);
          vi.spyOn(rows, "get").mockImplementation((key) => {
            const value = originalGet(key);
            return typeof value === "object" && value !== null ? structuredClone(value) : value;
          });
          let corruptAttempts = 0;
          const corruptSnapshot: OrchestrationV2ThreadDetailSnapshot = {
            ...initialSnapshot,
            projection: {
              ...initialSnapshot.projection,
              thread: {
                ...initialSnapshot.projection.thread,
                id: corruptThreadId,
                lineage: {
                  rootThreadId: corruptThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
              },
              turnItems: [],
              visibleTurnItems: [],
            },
          };
          const replaced = yield* tabB.updateThread!(environmentId, corruptThreadId, (current) => {
            corruptAttempts += 1;
            expect(Option.isNone(current)).toBe(true);
            return Option.some(corruptSnapshot);
          });
          expect(corruptAttempts).toBe(1);
          expect(Option.isSome(replaced)).toBe(true);
          expect(
            Option.getOrThrow(yield* tabB.loadThread(environmentId, corruptThreadId))
              .snapshotSequence,
          ).toBe(7);
        }),
      );
    }),
  );

  it.effect(
    "serializes subsequent thread updates behind an interrupted transaction committing after put",
    () =>
      Effect.gen(function* () {
        vi.stubGlobal("window", {});
        const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
        const environmentId = EnvironmentId.make("env-interrupt");
        const threadId = ThreadId.make("thread-interrupt");
        const projectId = ProjectId.make("project-interrupt");
        const providerInstanceId = ProviderInstanceId.make("codex");
        const makeSnapshot = (
          snapshotSequence: number,
          title: string,
        ): OrchestrationV2ThreadDetailSnapshot => ({
          snapshotSequence,
          projection: {
            thread: {
              id: threadId,
              projectId,
              title,
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
              forkedFrom: null,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            runs: [],
            attempts: [],
            nodes: [],
            subagents: [],
            providerSessions: [],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
            messages: [],
            plans: [],
            turnItems: [],
            checkpointScopes: [],
            checkpoints: [],
            contextHandoffs: [],
            contextTransfers: [],
            visibleTurnItems: [],
            updatedAt: now,
          },
        });

        const rows = new Map<string, unknown>();
        const putIssued = yield* Deferred.make<void>();
        let releaseStaleComplete: (() => void) | undefined;
        let putCount = 0;
        const events: Array<string> = [];

        const db = Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: (_storeName: string, mode?: IDBTransactionMode) => {
            const tx = Object.assign(new EventTarget(), { error: null });
            let pendingGet = false;
            let stagedPut: { key: string; value: unknown } | undefined;
            const commitTx = () => {
              if (stagedPut !== undefined) rows.set(stagedPut.key, stagedPut.value);
              tx.dispatchEvent(new Event("complete"));
            };
            const store = {
              get: (key: IDBValidKey) => {
                pendingGet = true;
                const request = Object.assign(new EventTarget(), {
                  result: rows.get(String(key)),
                  error: null,
                });
                queueMicrotask(() => {
                  request.result = rows.get(String(key));
                  request.dispatchEvent(new Event("success"));
                  if (mode === "readwrite") {
                    if (stagedPut !== undefined && putCount === 2) {
                      releaseStaleComplete = () => {
                        events.push("stale-committed");
                        commitTx();
                      };
                      Deferred.doneUnsafe(putIssued, Exit.void);
                    } else {
                      queueMicrotask(commitTx);
                    }
                  }
                });
                return request;
              },
              put: (value: unknown, key: IDBValidKey) => {
                putCount += 1;
                stagedPut = { key: String(key), value };
                if (!pendingGet) queueMicrotask(commitTx);
              },
              delete: (key: IDBValidKey) => {
                rows.delete(String(key));
                if (!pendingGet) queueMicrotask(commitTx);
              },
            };
            return Object.assign(tx, { objectStore: () => store });
          },
        }) as unknown as IDBDatabase;
        vi.stubGlobal("indexedDB", {
          open: vi.fn(() => {
            const request = Object.assign(new EventTarget(), { result: db, error: null });
            queueMicrotask(() => request.dispatchEvent(new Event("success")));
            return request;
          }),
        });

        yield* Effect.gen(function* () {
          const cache = yield* Persistence.EnvironmentCacheStore;
          yield* cache.saveThread(environmentId, makeSnapshot(7, "Base"));

          const staleFiber = yield* cache.updateThread!(environmentId, threadId, () =>
            Option.some(makeSnapshot(8, "Stale")),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(putIssued);
          yield* Fiber.interrupt(staleFiber);

          // The next update must wait for the interrupted transaction's commit before reading disk.
          let observedSeqDuringReset: number | undefined;
          const resetFiber = yield* cache.updateThread!(environmentId, threadId, (disk) => {
            events.push("reset-read");
            observedSeqDuringReset = Option.getOrUndefined(disk)?.snapshotSequence;
            return Option.some(makeSnapshot(6, "Restored"));
          }).pipe(Effect.forkChild({ startImmediately: true }));

          // Unrelated key reads run through the same IndexedDB queue; resetFiber stays blocked on the pending mutation.
          const barrierThreadId = ThreadId.make("thread-interrupt-barrier");
          expect(Option.isNone(yield* cache.loadThread(environmentId, barrierThreadId))).toBe(true);
          expect(Option.isNone(yield* cache.loadThread(environmentId, barrierThreadId))).toBe(true);
          expect(observedSeqDuringReset).toBeUndefined();

          releaseStaleComplete?.();
          yield* Fiber.join(resetFiber);

          expect(events).toEqual(["stale-committed", "reset-read"]);
          expect(observedSeqDuringReset).toBe(8);
          const final = Option.getOrThrow(yield* cache.loadThread(environmentId, threadId));
          expect(final.snapshotSequence).toBe(6);
          expect(final.projection.thread.title).toBe("Restored");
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
