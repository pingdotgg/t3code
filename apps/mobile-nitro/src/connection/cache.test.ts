import { describe, expect, it } from "@effect/vitest";
import { THREAD_CACHE_LIMITS } from "@t3tools/client-runtime/platform/thread-cache-ledger";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { createImageStore } from "./imageStore.ts";
import { createEnvironmentQueryStore, hashQueryKey } from "./queryCache.ts";
import { createThreadFiles } from "./threadFiles.ts";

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

describe("createThreadFiles", () => {
  const environmentId = EnvironmentId.make("env-a");

  // Every file counts as a quarter of the limit, unless `unlisted` gives it another size.
  function setup(unlisted: Record<string, number>) {
    const quarter = THREAD_CACHE_LIMITS.bytes / 4;
    const files = new Map(
      Object.keys(unlisted).map((threadId) => [`env-a/threads/${threadId}.json`, "old"]),
    );
    const sizeOf = (path: string) =>
      unlisted[/^env-a\/threads\/(\w+)\.json$/.exec(path)?.[1] ?? ""] ?? quarter;
    const within = (path: string) =>
      [...files.keys()].filter((file) => file === path || file.startsWith(`${path}/`));
    const write = async (path: string, contents: string) => void files.set(path, contents);
    const open = () =>
      createThreadFiles({
        readFile: async (path) => files.get(path),
        writeFile: write,
        writeCompressedFile: write,
        removeFiles: async (path) => within(path).forEach((file) => files.delete(file)),
        filesSize: async (path) => within(path).reduce((total, file) => total + sizeOf(file), 0),
      });
    const save = (threadId: string, savedAt = 1, wanted = true) =>
      open().save(environmentId, threadId, "new", savedAt, () => wanted);
    const read = (threadId: string) => open().read(environmentId, threadId);
    return { open, save, read };
  }

  it("keeps threads saved before the ledger readable until they no longer fit", async () => {
    const { open, save, read } = setup({ a: 1024, b: 1024 });
    expect(await save("b", 1, false)).toBe(false);
    expect(await read("b")).toBe("old");
    await save("b");
    expect([await read("a"), await read("b")]).toEqual(["old", "new"]);
    await save("c");
    await save("d");
    expect(await read("a")).toBe("old");
    // Four quarters and the old file are over the limit.
    await save("e");
    expect(await read("a")).toBeUndefined();
    expect(await read("b")).toBe("new");
    await open().remove(environmentId, "b");
    expect(await read("b")).toBeUndefined();
  });

  it("drops old threads by age, and at once when they alone exceed the limit", async () => {
    const aged = setup({ a: 1024 });
    await aged.save("b");
    await aged.save("c", THREAD_CACHE_LIMITS.ageMs + 2);
    expect([await aged.read("a"), await aged.read("b")]).toEqual([undefined, undefined]);
    const large = setup({ a: THREAD_CACHE_LIMITS.bytes + 1 });
    await large.save("b");
    expect([await large.read("a"), await large.read("b")]).toEqual([undefined, "new"]);
  });

  it("lists saves that run at the same time", async () => {
    const { open, read } = setup({});
    const files = open();
    await Promise.all(
      ["a", "b", "c", "d", "e"].map((threadId) =>
        files.save(environmentId, threadId, "new", 1, () => true),
      ),
    );
    expect([await read("a"), await read("b")]).toEqual([undefined, "new"]);
  });
});
