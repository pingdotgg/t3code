import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import { THREAD_CACHE_LIMITS } from "@t3tools/client-runtime/platform/thread-cache-ledger";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeThreadProjectionFixture } from "../test-fixtures";
import * as ConnectionStorage from "./storage";

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("IndexedDB thread cache", () => {
  it.effect("a background save fills a missing copy and replaces only an older one", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-background-save");
      const projection = makeThreadProjectionFixture();
      const sequenceAfter = (snapshotSequence: number, wanted = true) =>
        cache
          .saveThreadIfNewer(environmentId, { snapshotSequence, projection }, () => wanted)
          .pipe(
            Effect.andThen(cache.loadThread(environmentId, projection.thread.id)),
            Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
          );
      expect(yield* sequenceAfter(11, false)).toEqual(Option.none());
      expect(yield* sequenceAfter(11)).toEqual(Option.some(11));
      yield* cache.saveThread(environmentId, { snapshotSequence: 12, projection });
      expect(yield* sequenceAfter(11)).toEqual(Option.some(12));
      expect(yield* sequenceAfter(13)).toEqual(Option.some(13));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("the first save after an upgrade keeps older threads that fit and drops the rest", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-cache-bound");
      const projection = makeThreadProjectionFixture();
      const save = (id: string) => {
        const thread = { ...projection.thread, id: ThreadId.make(id) };
        return cache.saveThread(environmentId, {
          snapshotSequence: 1,
          projection: { ...projection, thread },
        });
      };
      const isReadable = (id: string) =>
        Effect.map(cache.loadThread(environmentId, ThreadId.make(id)), Option.isSome);
      const database = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const request = indexedDB.open("t3code:connection-runtime");
          await new Promise((resolve) => request.addEventListener("success", resolve));
          return request.result;
        }),
        (opened) => Effect.sync(() => opened.close()),
      );
      // Leaves the store as a version without the ledger does.
      const change = (run: (store: IDBObjectStore) => void) =>
        Effect.promise(async () => {
          const transaction = database.transaction("thread", "readwrite");
          run(transaction.objectStore("thread"));
          await new Promise((resolve) => transaction.addEventListener("complete", resolve));
        });
      const forgetLedger = change((store) => store.delete(`${environmentId}:\u0000ledger`));

      yield* save("a");
      yield* save("b");
      yield* forgetLedger;
      yield* save("b");
      expect([yield* isReadable("a"), yield* isReadable("b")]).toEqual([true, true]);

      const megabytes = THREAD_CACHE_LIMITS.bytes / 1024 / 1024;
      yield* change((store) => {
        for (let index = 0; index < megabytes + 8; index += 1) {
          const gzip = new Uint8Array(1024 * 1024);
          store.put({ head: "", gzip }, `${environmentId}:old-${String(index).padStart(2, "0")}`);
        }
      });
      yield* forgetLedger;
      yield* save("b");
      const oldThreads = yield* Effect.promise(async () => {
        const keys = IDBKeyRange.bound(`${environmentId}:old-`, `${environmentId}:old-\uffff`);
        const count = database.transaction("thread").objectStore("thread").count(keys);
        await new Promise((resolve) => count.addEventListener("success", resolve));
        return count.result;
      });
      expect(oldThreads).toBe(megabytes - 1);
      expect([yield* isReadable("a"), yield* isReadable("b")]).toEqual([true, true]);
      yield* cache.clear(environmentId);
    }).pipe(Effect.scoped, Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("a background save replaces a copy from before the server's backup was restored", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-restored-backup");
      const projection = makeThreadProjectionFixture();
      yield* cache.saveThread(environmentId, {
        snapshotSequence: 500,
        eventLogId: "log-before-restore",
        projection,
      });
      const restored = { snapshotSequence: 100, eventLogId: "log-restored", projection };
      yield* cache.saveThreadIfNewer(environmentId, restored, () => true);
      const saved = yield* cache.loadThread(environmentId, projection.thread.id);
      expect(Option.map(saved, (snapshot) => snapshot.snapshotSequence)).toEqual(Option.some(100));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
