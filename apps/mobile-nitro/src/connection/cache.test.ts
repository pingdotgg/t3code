import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { createEnvironmentQueryStore, hashQueryKey } from "./queryCache.ts";

describe("createEnvironmentQueryStore", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");

  it.effect("serves memory hits immediately and survives cold reloads from disk for 30 days", () =>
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
        removeFile: async (path: string) => {
          files.delete(path);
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

      yield* TestClock.adjust("31 days");
      const muchLater = createEnvironmentQueryStore(backend);
      expect(yield* muchLater.store.load(envA, '["pull-requests","list"]')).toEqual(Option.none());
      expect(files.size).toBe(0);
      // An app that stayed open still has it in memory.
      expect(yield* reopened.store.load(envA, '["pull-requests","list"]')).toEqual(Option.none());

      // An answer that is saved while the expired file is still being read stays.
      let finishRead = () => {};
      const racing = createEnvironmentQueryStore({
        ...backend,
        readFile: () =>
          new Promise((resolve) => {
            finishRead = () => resolve(JSON.stringify({ key: "list", payload: "old", savedAt: 0 }));
          }),
      });
      const loading = yield* Effect.forkChild(racing.store.load(envA, "list"), {
        startImmediately: true,
      });
      yield* racing.store.save(envA, "list", "new");
      finishRead();
      expect(yield* Fiber.join(loading)).toEqual(Option.some("new"));
      expect(files.size).toBe(1);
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
        removeFile: async (path) => {
          files.delete(path);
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
        JSON.stringify({ key: "different-key", payload: "wrong", savedAt: 0 }),
      );
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());
    }),
  );
});
