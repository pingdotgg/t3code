import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import {
  createEnvironmentQueryStore,
  hashQueryKey,
  queryCachePath,
} from "./environmentQueryStore.ts";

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

      yield* Effect.promise(() => queryStore.clearEnvironment(envA, async () => files.clear()));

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

  it.effect("removes files after writes in flight and before saves made meanwhile", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      const writeStarted = Promise.withResolvers<void>();
      const releaseWrite = Promise.withResolvers<void>();
      const removeStarted = Promise.withResolvers<void>();
      const releaseRemove = Promise.withResolvers<void>();
      const { store, clearEnvironment } = createEnvironmentQueryStore({
        readFile: async (path) => files.get(path),
        writeFile: async (path, contents) => {
          if (path === queryCachePath(envA, "writing")) {
            writeStarted.resolve();
            await releaseWrite.promise;
          }
          files.set(path, contents);
        },
      });
      files.set(
        queryCachePath(envA, "on-disk"),
        JSON.stringify({ key: "on-disk", payload: "old" }),
      );

      const writing = yield* Effect.forkChild(store.save(envA, "writing", "old"));
      yield* Effect.promise(() => writeStarted.promise);
      // Finishes although another key's write is still in flight.
      yield* store.save(envA, "other", "old");
      let removing = false;
      const clearing = clearEnvironment(envA, async () => {
        removing = true;
        removeStarted.resolve();
        await releaseRemove.promise;
        files.clear();
      });
      // Another environment's save runs to its end, and the removal still waits for the write.
      yield* store.save(envB, "other", "value");
      expect(removing).toBe(false);
      releaseWrite.resolve();
      yield* Effect.promise(() => removeStarted.promise);

      const fresh = yield* Effect.forkChild(store.save(envA, "fresh", "new"), {
        startImmediately: true,
      });
      expect(yield* store.load(envA, "on-disk")).toEqual(Option.none());
      expect(yield* store.load(envA, "fresh")).toEqual(Option.some("new"));

      releaseRemove.resolve();
      yield* Effect.promise(() => clearing);
      yield* Fiber.joinAll([writing, fresh]);
      expect([...files]).toEqual([
        [queryCachePath(envA, "fresh"), JSON.stringify({ key: "fresh", payload: "new" })],
      ]);
    }),
  );

  it.effect("drops a disk read that a clear or a save overtook", () =>
    Effect.gen(function* () {
      const reads: Array<PromiseWithResolvers<string | undefined>> = [];
      const { store, clearEnvironment } = createEnvironmentQueryStore({
        readFile: () => {
          const read = Promise.withResolvers<string | undefined>();
          reads.push(read);
          return read.promise;
        },
        writeFile: async () => {},
      });
      const startLoad = Effect.forkChild(store.load(envA, "key"), { startImmediately: true });
      const old = JSON.stringify({ key: "key", payload: "old" });

      const cleared = yield* startLoad;
      yield* Effect.promise(() => clearEnvironment(envA, async () => {}));
      reads[0]!.resolve(old);
      expect(yield* Fiber.join(cleared)).toEqual(Option.none());

      const saved = yield* startLoad;
      yield* store.save(envA, "key", "new");
      reads[1]!.resolve(old);
      expect(yield* Fiber.join(saved)).toEqual(Option.some("new"));
      expect(yield* store.load(envA, "key")).toEqual(Option.some("new"));
    }),
  );

  it.effect("writes the latest queued save of each key, evicted or not, unless interrupted", () =>
    Effect.gen(function* () {
      const writes: Array<string> = [];
      const idle = Promise.withResolvers<void>();
      const { store } = createEnvironmentQueryStore({
        maxEntries: 1,
        readFile: async () => undefined,
        writeFile: async (_path, contents) => void writes.push(contents),
        waitUntilIdle: () => idle.promise,
      });
      const startSave = (key: string, payload: string) =>
        Effect.forkChild(store.save(envA, key, payload), { startImmediately: true });

      const saves = [
        yield* startSave("evicted", "old"),
        yield* startSave("evicted", "new"),
        yield* startSave("other", "value"),
      ];
      const interrupted = yield* startSave("interrupted", "value");
      yield* Fiber.interrupt(interrupted);
      idle.resolve();
      yield* Fiber.joinAll(saves);

      expect(writes).toEqual([
        JSON.stringify({ key: "evicted", payload: "new" }),
        JSON.stringify({ key: "other", payload: "value" }),
      ]);
    }),
  );
});
