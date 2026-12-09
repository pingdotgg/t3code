import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import { createEnvironmentQueryStore, hashQueryKey, queryCachePath } from "./queryCache.ts";

describe("createEnvironmentQueryStore", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");

  it.effect("serves memory hits immediately and survives cold reloads from disk", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      let reads = 0;
      const backend = {
        readFile: async (path: string) => {
          reads += 1;
          return files.get(path);
        },
        writeFile: async (path: string, contents: string) => {
          files.set(path, contents);
        },
      };

      const first = createEnvironmentQueryStore(backend);
      yield* first.store.save(envA, '["pull-requests","list"]', '{"entries":[1]}');
      const memoryHit = yield* first.store.load(envA, '["pull-requests","list"]');
      expect(memoryHit).toEqual(Option.some('{"entries":[1]}'));
      expect(reads).toBe(0);

      // Simulate a cold restart with a fresh in-memory cache over the same disk files.
      const reopened = createEnvironmentQueryStore(backend);
      const diskHit = yield* reopened.store.load(envA, '["pull-requests","list"]');
      expect(diskHit).toEqual(Option.some('{"entries":[1]}'));
      expect(reads).toBe(1);
    }),
  );

  it.effect("clears only the target environment and ignores corrupt or mismatched files", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      const queryStore = createEnvironmentQueryStore({
        readFile: async (path) => files.get(path),
        writeFile: async (path, contents) => {
          files.set(path, contents);
        },
      });

      yield* queryStore.store.save(envA, "key-1", "payload-a");
      yield* queryStore.store.save(envB, "key-1", "payload-b");

      queryStore.clearEnvironment(envA);
      files.clear();

      expect(yield* queryStore.store.load(envA, "key-1")).toEqual(Option.none());
      expect(yield* queryStore.store.load(envB, "key-1")).toEqual(Option.some("payload-b"));

      // Corrupt disk payload returns None safely.
      const key = "corrupt-key";
      files.set(`${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`, "{bad json");
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());

      // Mismatched envelope key returns None safely (protects against hash collisions).
      files.set(
        `${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`,
        JSON.stringify({ key: "different-key", payload: "wrong" }),
      );
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());
    }),
  );

  it.effect("keeps clears and newer saves ahead of in-flight reads and evictions", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      const reads = yield* Queue.unbounded<() => void>();
      const idleWaits = yield* Queue.unbounded<void>();
      const idle = yield* Deferred.make<void>();
      const queryStore = createEnvironmentQueryStore({
        readFile: (path) =>
          new Promise((resolve) => Queue.offerUnsafe(reads, () => resolve(files.get(path)))),
        writeFile: async (path, contents) => {
          files.set(path, contents);
        },
        waitUntilIdle: Queue.offer(idleWaits, undefined).pipe(Effect.andThen(Deferred.await(idle))),
        maxEntries: 1,
      });
      const stored = (environmentId: EnvironmentId, key: string) =>
        files.get(queryCachePath(environmentId, key));
      files.set(queryCachePath(envA, "k"), JSON.stringify({ key: "k", payload: "old" }));
      files.set(queryCachePath(envB, "k"), JSON.stringify({ key: "k", payload: "v1" }));

      const clearedLoad = yield* queryStore.store.load(envA, "k").pipe(Effect.forkChild);
      const readCleared = yield* Queue.take(reads);
      queryStore.clearEnvironment(envA);
      readCleared();
      expect(yield* Fiber.join(clearedLoad)).toEqual(Option.none());

      const staleLoad = yield* queryStore.store.load(envB, "k").pipe(Effect.forkChild);
      const readStale = yield* Queue.take(reads);
      const save = yield* queryStore.store.save(envB, "k", "v2").pipe(Effect.forkChild);
      yield* Queue.take(idleWaits);
      readStale();
      expect(yield* Fiber.join(staleLoad)).toEqual(Option.some("v2"));

      const evictingSave = yield* queryStore.store.save(envB, "other", "x").pipe(Effect.forkChild);
      yield* Queue.take(idleWaits);
      yield* Deferred.succeed(idle, undefined);
      yield* Fiber.join(save);
      yield* Fiber.join(evictingSave);
      expect(stored(envB, "k")).toBe(JSON.stringify({ key: "k", payload: "v2" }));
      expect(stored(envB, "other")).toBe(JSON.stringify({ key: "other", payload: "x" }));
    }),
  );
});
