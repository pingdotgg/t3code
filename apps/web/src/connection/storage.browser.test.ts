import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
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

  it.effect("the first save drops threads of unknown size, and later saves keep each other", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-cache-bound");
      const projection = makeThreadProjectionFixture();
      const threadId = projection.thread.id;
      // Opens the database, so that the rows below land in the app's own schema.
      yield* cache.loadThread(environmentId, threadId);
      const database = yield* Effect.promise(
        () =>
          new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open("t3code:connection-runtime");
            request.addEventListener("success", () => resolve(request.result));
            request.addEventListener("error", () => reject(request.error));
          }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => database.close()));
      const storedThreads = () =>
        new Promise<number>((resolve) => {
          const count = database
            .transaction("thread")
            .objectStore("thread")
            .count(
              IDBKeyRange.bound(
                `${environmentId}:thread-old-`,
                `${environmentId}:thread-old-\uffff`,
              ),
            );
          count.addEventListener("success", () => resolve(count.result));
        });
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            const transaction = database.transaction("thread", "readwrite");
            for (let index = 0; index < 3; index += 1) {
              transaction
                .objectStore("thread")
                .put({ head: "", gzip: new Uint8Array(1) }, `${environmentId}:thread-old-${index}`);
            }
            transaction.addEventListener("complete", () => resolve());
          }),
      );
      yield* cache.saveThread(environmentId, { snapshotSequence: 1, projection });
      expect(yield* Effect.promise(storedThreads)).toBe(0);
      const other = { ...projection, thread: { ...projection.thread, id: ThreadId.make("other") } };
      yield* cache.saveThread(environmentId, { snapshotSequence: 1, projection: other });
      expect(Option.isSome(yield* cache.loadThread(environmentId, other.thread.id))).toBe(true);
      expect(Option.isSome(yield* cache.loadThread(environmentId, threadId))).toBe(true);
      yield* cache.clear(environmentId);
    }).pipe(Effect.scoped, Effect.provide(ConnectionStorage.layer)),
  );
});
