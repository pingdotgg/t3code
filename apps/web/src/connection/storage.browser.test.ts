import { makeStoredThreadSnapshotEncoder, Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

import { makeThreadProjectionFixture } from "../test-fixtures";
import * as ConnectionStorage from "./storage";

const inThreadStore = <A>(database: string, use: (store: IDBObjectStore) => IDBRequest<A>) =>
  new Promise<A>((resolve, reject) => {
    const open = indexedDB.open(database);
    open.addEventListener("error", () => reject(open.error));
    open.addEventListener("success", () => {
      const transaction = open.result.transaction("thread", "readwrite");
      const request = use(transaction.objectStore("thread"));
      transaction.addEventListener("complete", () => {
        open.result.close();
        resolve(request.result);
      });
    });
  });
const savedKeys = (database: string, environmentId: EnvironmentId) =>
  inThreadStore(database, (store) =>
    store.getAllKeys(IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`)),
  );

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

  it.effect("drops the least recently saved threads once an environment exceeds its budget", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-budget");
      const projection = makeThreadProjectionFixture();
      // Opens the database, so the rows below can be written beside the store's own.
      yield* cache.clear(environmentId);
      const bytes = 12 * 1024 * 1024;
      // The test clock stands at 0, so these are older than the save below.
      for (const age of [1, 2, 3]) {
        yield* Effect.promise(() =>
          inThreadStore("t3code:thread-cache", (store) =>
            store.put({ environmentId, updatedAt: -age, bytes }, `${environmentId}:age-${age}`),
          ),
        );
      }

      yield* cache.saveThread(environmentId, { snapshotSequence: 1, projection });

      yield* Effect.promise(() =>
        vi.waitFor(async () =>
          expect(await savedKeys("t3code:thread-cache", environmentId)).toEqual([
            `${environmentId}:age-1`,
            `${environmentId}:age-2`,
            `${environmentId}:${projection.thread.id}`,
          ]),
        ),
      );
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("keeps threads saved before the budget, and removes them with their environment", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-unbounded");
      const removed = EnvironmentId.make("thread-unbounded-removed");
      const projection = makeThreadProjectionFixture();
      const key = `${environmentId}:${projection.thread.id}`;
      // The record an older build saved, in the database it still opens at version 5.
      const text = Option.getOrThrow(
        yield* makeStoredThreadSnapshotEncoder({ format: "full", yieldToHost: Effect.void })({
          environmentId,
          threadId: projection.thread.id,
          snapshot: { snapshotSequence: 7, projection },
        }),
      );
      const saved = {
        head: text.slice(0, text.indexOf('"projection":')),
        gzip: new Uint8Array(
          yield* Effect.promise(() =>
            new Response(
              new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
            ).arrayBuffer(),
          ),
        ),
      };
      const unbounded = "t3code:connection-runtime";
      yield* cache.clear(environmentId);
      yield* Effect.promise(() => inThreadStore(unbounded, (store) => store.put(saved, key)));
      yield* Effect.promise(() =>
        inThreadStore(unbounded, (store) => store.put(saved, `${removed}:thread`)),
      );
      const sequence = cache
        .loadThread(environmentId, projection.thread.id)
        .pipe(Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)));

      expect(yield* sequence).toEqual(Option.some(7));
      yield* cache.clear(removed);
      expect(yield* Effect.promise(() => savedKeys(unbounded, removed))).toEqual([]);

      yield* cache.saveThread(EnvironmentId.make("thread-unbounded-other"), {
        snapshotSequence: 1,
        projection,
      });
      yield* Effect.promise(() =>
        vi.waitFor(async () => expect(await savedKeys(unbounded, environmentId)).toEqual([])),
      );
      expect(yield* sequence).toEqual(Option.some(7));
      yield* cache.clear(environmentId);
      yield* cache.clear(EnvironmentId.make("thread-unbounded-other"));
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
