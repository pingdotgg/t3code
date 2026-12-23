import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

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

  it.effect("drops the least recently saved threads once an environment exceeds its budget", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-budget");
      const projection = makeThreadProjectionFixture();
      // Opens the database, so the rows below can be written beside the store's own.
      yield* cache.clear(environmentId);
      // A copy saved without a bound, in the store an older build still opens at version 5.
      const unbounded = (save: boolean) =>
        new Promise<number>((resolve, reject) => {
          const open = indexedDB.open("t3code:connection-runtime", 5);
          open.addEventListener("error", () => reject(open.error));
          open.addEventListener("success", () => {
            const store = open.result.transaction("thread", "readwrite").objectStore("thread");
            if (save) store.put("saved before the budget", `${environmentId}:unbounded`);
            const count = store.count();
            count.addEventListener("success", () => {
              open.result.close();
              resolve(count.result);
            });
          });
        });
      expect(yield* Effect.promise(() => unbounded(true))).toBeGreaterThan(0);
      const savedKeys = () =>
        new Promise<ReadonlyArray<IDBValidKey>>((resolve, reject) => {
          const open = indexedDB.open("t3code:thread-cache");
          open.addEventListener("error", () => reject(open.error));
          open.addEventListener("success", () => {
            const keys = open.result
              .transaction("thread")
              .objectStore("thread")
              .getAllKeys(IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`));
            keys.addEventListener("success", () => {
              open.result.close();
              resolve(keys.result);
            });
          });
        });
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            const open = indexedDB.open("t3code:thread-cache");
            open.addEventListener("error", () => reject(open.error));
            open.addEventListener("success", () => {
              const transaction = open.result.transaction("thread", "readwrite");
              const bytes = 12 * 1024 * 1024;
              // The test clock stands at 0, so these are older than the save below.
              for (const age of [1, 2, 3]) {
                transaction
                  .objectStore("thread")
                  .put({ environmentId, updatedAt: -age, bytes }, `${environmentId}:age-${age}`);
              }
              transaction.addEventListener("complete", () => {
                open.result.close();
                resolve();
              });
            });
          }),
      );

      yield* cache.saveThread(environmentId, { snapshotSequence: 1, projection });

      yield* Effect.promise(() =>
        vi.waitFor(async () =>
          expect(await savedKeys()).toEqual([
            `${environmentId}:age-1`,
            `${environmentId}:age-2`,
            `${environmentId}:${projection.thread.id}`,
          ]),
        ),
      );
      yield* Effect.promise(() => vi.waitFor(async () => expect(await unbounded(false)).toBe(0)));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
