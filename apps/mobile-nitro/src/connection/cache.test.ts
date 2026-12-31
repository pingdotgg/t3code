import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { createImageStore } from "./imageStore.ts";
import { createEnvironmentQueryStore, hashQueryKey } from "./queryCache.ts";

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
        removeFiles: async (directory: string) => {
          for (const path of files.keys()) {
            if (path.startsWith(`${directory}/`)) files.delete(path);
          }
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
        removeFiles: async (directory) => {
          for (const path of files.keys()) {
            if (path.startsWith(`${directory}/`)) files.delete(path);
          }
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

  it.effect("does not resurrect a disk payload after the environment is cleared", () =>
    Effect.gen(function* () {
      const readStarted = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<string | undefined>();
      const queryStore = createEnvironmentQueryStore({
        readFile: async () => {
          readStarted.resolve();
          return releaseRead.promise;
        },
        writeFile: async () => {},
        removeFiles: async () => {},
      });

      const loading = yield* Effect.forkChild(queryStore.store.load(envA, "key"));
      yield* Effect.promise(() => readStarted.promise);
      queryStore.clearEnvironment(envA);
      releaseRead.resolve(JSON.stringify({ key: "key", payload: "stale" }));

      expect(yield* Fiber.join(loading)).toEqual(Option.none());
    }),
  );

  it.effect("waits for query files to be removed before loading during a clear", () =>
    Effect.gen(function* () {
      const removeStarted = Promise.withResolvers<void>();
      const releaseRemove = Promise.withResolvers<void>();
      const key = "key";
      const path = `${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`;
      const files = new Map([[path, JSON.stringify({ key, payload: "stale" })]]);
      const queryStore = createEnvironmentQueryStore({
        readFile: async (file) => files.get(file),
        writeFile: async (file, contents) => {
          files.set(file, contents);
        },
        removeFiles: async (directory) => {
          removeStarted.resolve();
          await releaseRemove.promise;
          for (const file of files.keys()) {
            if (file.startsWith(`${directory}/`)) files.delete(file);
          }
        },
      });

      const clearing = queryStore.clearEnvironment(envA);
      yield* Effect.promise(() => removeStarted.promise);
      const loading = yield* Effect.forkChild(queryStore.store.load(envA, key));
      releaseRemove.resolve();

      yield* Effect.promise(() => clearing);
      expect(yield* Fiber.join(loading)).toEqual(Option.none());
      expect(files.has(path)).toBe(false);
    }),
  );

  it.effect("drains a native query write before removing cleared files", () =>
    Effect.gen(function* () {
      const writeStarted = Promise.withResolvers<void>();
      const releaseWrite = Promise.withResolvers<void>();
      const key = "key";
      const path = `${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`;
      const files = new Map<string, string>();
      const queryStore = createEnvironmentQueryStore({
        readFile: async (file) => files.get(file),
        writeFile: async (file, contents) => {
          writeStarted.resolve();
          await releaseWrite.promise;
          files.set(file, contents);
        },
        removeFiles: async (directory) => {
          for (const file of files.keys()) {
            if (file.startsWith(`${directory}/`)) files.delete(file);
          }
        },
      });

      const saving = yield* Effect.forkChild(queryStore.store.save(envA, key, "stale"));
      yield* Effect.promise(() => writeStarted.promise);
      const clearing = queryStore.clearEnvironment(envA);
      releaseWrite.resolve();

      yield* Fiber.join(saving);
      yield* Effect.promise(() => clearing);
      expect(files.has(path)).toBe(false);
    }),
  );

  it.effect("does not let a disk load overwrite a concurrent save", () =>
    Effect.gen(function* () {
      const readStarted = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<string | undefined>();
      const writeStarted = Promise.withResolvers<void>();
      const key = "key";
      const path = `${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`;
      const files = new Map([[path, JSON.stringify({ key, payload: "old" })]]);
      const queryStore = createEnvironmentQueryStore({
        readFile: async () => {
          readStarted.resolve();
          return releaseRead.promise;
        },
        writeFile: async (file, contents) => {
          files.set(file, contents);
          writeStarted.resolve();
        },
        removeFiles: async () => {},
      });

      const loading = yield* Effect.forkChild(queryStore.store.load(envA, key));
      yield* Effect.promise(() => readStarted.promise);
      const saving = yield* Effect.forkChild(queryStore.store.save(envA, key, "new"));
      yield* Effect.promise(() => writeStarted.promise);
      releaseRead.resolve(JSON.stringify({ key, payload: "old" }));

      expect(yield* Fiber.join(loading)).toEqual(Option.some("new"));
      yield* Fiber.join(saving);
      expect(files.get(path)).toBe(JSON.stringify({ key, payload: "new" }));
    }),
  );
});

describe("createImageStore", () => {
  const environmentId = EnvironmentId.make("env-a");

  function setup(megabytes: number) {
    const image = new Uint8Array(megabytes * 1024 * 1024);
    image.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const files = new Map<string, ArrayBuffer>();
    let downloads = 0;
    const open = () => {
      const store = createImageStore({
        readFile: async (path) => {
          const bytes = files.get(path);
          if (bytes === undefined) throw new Error("No such file");
          return bytes;
        },
        writeFile: async (path, bytes) => {
          files.set(path, bytes);
        },
        removeFiles: async (path) => {
          for (const file of files.keys()) if (file.startsWith(`${path}/`)) files.delete(file);
        },
        filesSize: async (path) =>
          [...files].reduce(
            (size, [file, bytes]) => (file.startsWith(`${path}/`) ? size + bytes.byteLength : size),
            0,
          ),
        fileName: (key) => `${key}.image`,
      });
      const clear = () => store.clearEnvironment(environmentId);
      const load = async (key: string, meanwhile = () => {}, mayStay = () => true) => {
        await store.load(
          environmentId,
          key,
          async () => {
            downloads += 1;
            meanwhile();
            return image.buffer;
          },
          mayStay,
        );
        // Resolves once every write before it is done.
        await store.clearEnvironment(EnvironmentId.make("env-b"));
      };
      return { load, clear };
    };
    const stored = () => [...files.keys()].flatMap((file) => /(\w+)\.image$/.exec(file)?.[1] ?? []);
    return { open, stored, downloads: () => downloads };
  }

  it("stores no download of an environment that was cleared or removed meanwhile", async () => {
    const { open, stored, downloads } = setup(1);
    const { load, clear } = open();
    await load("kept");
    await load("kept");
    expect(downloads()).toBe(1);

    const lookup = load("clearedInLookup");
    await clear();
    await lookup;
    await load("clearedInDownload", clear);
    let registered = true;
    await load(
      "removed",
      () => {
        registered = false;
      },
      () => registered,
    );
    expect(stored()).toEqual(["kept"]);
  });

  it("keeps the newest images within its limit, also after an app start", async () => {
    const { open, stored } = setup(10);
    const { load } = open();
    for (const key of "abcdefghijkl") await load(key);
    // Both folders are full now, and only the older one may be emptied.
    await open().load("m");
    expect(stored().sort().join("")).toBe("ghijklm");
  });
});
