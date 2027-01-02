import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
  const sizeOf = (files: Map<string, string>) => async (path: string) =>
    [...files].reduce(
      (total, [file, contents]) => total + (file.startsWith(`${path}/`) ? contents.length : 0),
      0,
    );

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
        filesSize: sizeOf(files),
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
      expect(reads).toBe(2);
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
        filesSize: sizeOf(files),
      });

      yield* queryStore.store.save(envA, "key-1", "payload-a");
      yield* queryStore.store.save(envB, "key-1", "payload-b");

      yield* Effect.promise(() => queryStore.clearEnvironment(envA));
      files.clear();

      expect(yield* queryStore.store.load(envA, "key-1")).toEqual(Option.none());
      expect(yield* queryStore.store.load(envB, "key-1")).toEqual(Option.some("payload-b"));

      // Corrupt disk payload returns None safely.
      const key = "corrupt-key";
      files.set(`${encodeURIComponent(envA)}/queries/0/${hashQueryKey(key)}.json`, "{bad json");
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());

      // Mismatched envelope key returns None safely (protects against hash collisions).
      files.set(
        `${encodeURIComponent(envA)}/queries/0/${hashQueryKey(key)}.json`,
        JSON.stringify({ key: "different-key", payload: "wrong", savedAt: 0 }),
      );
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());
    }),
  );

  it.effect("keeps recent answers within the limits, also after an app start", () =>
    Effect.gen(function* () {
      const thread = `${envA}/threads/thread.json`;
      // An answer an app version without limits left behind, and a file that is no answer.
      const files = new Map([
        [`${envA}/queries/0123456789abcdef.json`, "{}"],
        [thread, "{}"],
      ]);
      let writes = 0;
      let duringSave: Effect.Effect<unknown> = Effect.void;
      const open = () =>
        createEnvironmentQueryStore({
          readFile: async (path) => files.get(path),
          writeFile: async (path, contents) => {
            writes += 1;
            files.set(path, contents);
          },
          removeFiles: removeFrom(files),
          filesSize: sizeOf(files),
          waitUntilIdle: Effect.suspend(() => Effect.asVoid(duringSave)),
        }).store;
      const stored = (key: string) => open().load(envA, key);
      const megabytes = (count: number) => "x".repeat(count * 1024 * 1024);

      const first = open();
      yield* first.save(envA, "small", "{}");
      writes = 0;
      for (let index = 0; index < 80; index++) yield* first.save(envA, "small", "{}");
      expect(writes).toBe(0);
      expect(files.has(`${envA}/queries/0123456789abcdef.json`)).toBe(false);

      // An answer that keeps changing is counted once, so it pushes nothing out.
      for (let index = 0; index < 20; index++)
        yield* first.save(envA, "changing", index + megabytes(3));
      expect(yield* stored("small")).toEqual(Option.some("{}"));

      for (let index = 0; index < 20; index++)
        yield* open().save(envA, `large-${index}`, index + megabytes(3));
      expect(yield* Effect.promise(() => sizeOf(files)(`${envA}/queries`))).toBeLessThan(
        32 * 1024 * 1024,
      );
      expect(yield* stored("small")).toEqual(Option.none());
      expect(yield* stored("large-15")).toEqual(Option.some(15 + megabytes(3)));

      const last = open();
      duringSave = last.load(envA, "large-19");
      yield* last.save(envA, "large-19", megabytes(5));
      duringSave = Effect.void;
      expect(yield* last.load(envA, "large-19")).toEqual(Option.none());
      expect(yield* stored("large-19")).toEqual(Option.none());

      yield* last.save(envA, "small", "{}");
      yield* TestClock.adjust("31 days");
      expect(yield* last.load(envA, "small")).toEqual(Option.none());
      expect(yield* stored("small")).toEqual(Option.none());
      expect(files.has(thread)).toBe(true);
    }),
  );

  it.effect("writes the newest answer even when memory is full, and nothing after a clear", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      const writing = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const open = () =>
        createEnvironmentQueryStore({
          readFile: async (path) => files.get(path),
          writeFile: async (path, contents) => {
            if (path.startsWith(`${envB}/queries/0/`)) {
              writing.resolve();
              await gate.promise;
            }
            files.set(path, contents);
          },
          removeFiles: removeFrom(files),
          filesSize: sizeOf(files),
          maxEntries: 1,
        });
      const queryStore = open();
      const saves = yield* Effect.forEach(
        [
          [envB, "under way", "{}"],
          [envA, "a", "old"],
          [envA, "a", "new"],
          [envA, "b", "{}"],
          [envB, "waiting", "{}"],
        ] as const,
        ([environmentId, key, payload]) => queryStore.store.save(environmentId, key, payload),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);
      yield* Effect.promise(() => writing.promise);
      const events: string[] = [];
      const cleared = queryStore.clearEnvironment(envB).then(() => {
        events.push("cleared");
        return removeFrom(files)(envB);
      });
      yield* Effect.promise(() => Promise.resolve());
      events.push("released");
      gate.resolve();
      yield* Fiber.join(saves);
      yield* Effect.promise(() => cleared);

      expect(events).toEqual(["released", "cleared"]);
      expect(yield* open().store.load(envA, "a")).toEqual(Option.some("new"));
      expect(yield* open().store.load(envA, "b")).toEqual(Option.some("{}"));
      expect([...files.keys()].filter((path) => path.startsWith(envB))).toEqual([]);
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
