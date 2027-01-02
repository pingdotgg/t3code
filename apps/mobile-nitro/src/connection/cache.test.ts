import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { createImageStore } from "./imageStore.ts";
import { createEnvironmentQueryStore, hashQueryKey } from "./queryCache.ts";

describe("createEnvironmentQueryStore", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const removeFrom = (files: Map<string, string>) => async (path: string) => {
    for (const file of files.keys())
      if (file === path || file.startsWith(`${path}/`)) files.delete(file);
  };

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
        removeFiles: removeFrom(files),
      };

      const first = createEnvironmentQueryStore(backend);
      yield* first.store.save(envA, '["pull-requests","list"]', '{"entries":[1]}');
      reads = 0;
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
        removeFiles: removeFrom(files),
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

  it.effect("keeps the newest answers within the limits, also after an app start", () =>
    Effect.gen(function* () {
      const thread = `${envA}/threads/thread.json`;
      // An answer an app version without limits left behind, and a file that is no answer.
      const files = new Map([
        [`${envA}/queries/0123456789abcdef.json`, "{}"],
        [thread, "{}"],
      ]);
      let writes = 0;
      const open = () =>
        createEnvironmentQueryStore({
          readFile: async (path) => files.get(path),
          writeFile: async (path, contents) => {
            writes += 1;
            files.set(path, contents);
          },
          removeFiles: removeFrom(files),
        }).store;
      const answers = () =>
        [...files.keys()].filter((path) => /queries\/[0-9a-f]{16}\.json$/.test(path)).length;
      const isStored = (key: string) => open().load(envA, key).pipe(Effect.map(Option.isSome));

      const first = open();
      for (let index = 0; index < 200; index++) yield* first.save(envA, `row-${index}`, "{}");
      writes = 0;
      yield* first.save(envA, "row-199", "{}");
      expect(writes).toBe(0);
      const second = open();
      for (let index = 200; index < 300; index++) yield* second.save(envA, `row-${index}`, "{}");
      expect(answers()).toBe(256);
      expect(yield* isStored("row-43")).toBe(false);
      expect(yield* isStored("row-44")).toBe(true);

      const megabytes = (count: number) => "x".repeat(count * 1024 * 1024);
      for (let index = 0; index < 9; index++)
        yield* second.save(envA, `large-${index}`, megabytes(4));
      expect(answers()).toBe(8);
      yield* second.save(envA, "large-8", megabytes(5));
      expect(yield* isStored("large-8")).toBe(false);

      yield* TestClock.adjust("31 days");
      expect(yield* isStored("large-7")).toBe(false);
      yield* second.save(envA, "today", "{}");
      expect(answers()).toBe(1);
      expect(files.has(thread)).toBe(true);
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
