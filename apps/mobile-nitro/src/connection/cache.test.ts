import { describe, expect, it } from "@effect/vitest";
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
  const MIB = 1024 * 1024;

  function makeFiles() {
    const files = new Map<string, string>();
    const sizes = new Map<string, number>();
    const under = (path: string) => [...files.keys()].filter((key) => key.startsWith(`${path}/`));
    const threadFiles = () =>
      createThreadFiles({
        readFile: async (path) => files.get(path),
        writeFile: async (path, contents) => void files.set(path, contents),
        writeCompressedFile: async (path, contents) => void files.set(path, contents),
        removeFiles: async (path) => {
          files.delete(path);
          for (const key of under(path)) files.delete(key);
        },
        filesSize: async (path) =>
          under(path).reduce((total, key) => total + (sizes.get(key) ?? 0), 0),
      });
    return { files, sizes, threadFiles };
  }

  it.effect("keeps the newer copies when a folder fills, across an app start", () =>
    Effect.promise(async () => {
      const { files, sizes, threadFiles } = makeFiles();
      const first = threadFiles();
      await first.write(environmentId, "a", "a1");
      await first.write(environmentId, "b", "b1");
      await first.trim(environmentId);
      expect([...files.keys()]).toEqual(["env-a/threads-0/a.json", "env-a/threads-0/b.json"]);

      // Far past the budget, as sixteen large saves between two trims leave it.
      sizes.set("env-a/threads-0/a.json", 40 * MIB);
      await first.trim(environmentId);
      await first.write(environmentId, "a", "a2");

      const reopened = threadFiles();
      expect(await reopened.read(environmentId, "a")).toBe("a2");
      expect(await reopened.read(environmentId, "b")).toBe("b1");

      sizes.set("env-a/threads-1/a.json", 17 * MIB);
      await reopened.trim(environmentId);
      expect(await reopened.read(environmentId, "a")).toBe("a2");
      expect(await reopened.read(environmentId, "b")).toBeUndefined();

      await reopened.remove(environmentId, "a");
      expect(await reopened.read(environmentId, "a")).toBeUndefined();
    }),
  );

  it.effect("drops copies from before the budget without the thread just saved", () =>
    Effect.promise(async () => {
      const { files, sizes, threadFiles } = makeFiles();
      files.set("env-a/threads/old.json", "old");
      files.set("env-a/threads/new.json", "stale");
      sizes.set("env-a/threads/old.json", 40 * MIB);
      const store = threadFiles();
      expect(await store.read(environmentId, "old")).toBe("old");
      await store.write(environmentId, "new", "new");
      await store.trim(environmentId);

      const reopened = threadFiles();
      expect(await reopened.read(environmentId, "old")).toBeUndefined();
      expect(await reopened.read(environmentId, "new")).toBe("new");

      // Within the budget they stay readable until the newer folder first fills.
      const small = makeFiles();
      small.files.set("env-a/threads/old.json", "old");
      small.sizes.set("env-a/threads/old.json", MIB);
      const kept = small.threadFiles();
      await kept.write(environmentId, "new", "new");
      await kept.trim(environmentId);
      expect(await small.threadFiles().read(environmentId, "old")).toBe("old");
    }),
  );
});
