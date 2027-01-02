import { describe, expect, it } from "@effect/vitest";
import { makeCacheClearOrder } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { createImageStore } from "./imageStore.ts";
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

      yield* queryStore.clearEnvironment(
        envA,
        Effect.sync(() => files.clear()),
      );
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

  function gate() {
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, opened: Effect.promise(() => opened), promise: opened };
  }

  it.effect("a clear removes what a save was still writing and keeps saves made during it", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      const writing = gate();
      const native = gate();
      const fresh = gate();
      const queryStore = createEnvironmentQueryStore({
        readFile: async (path) => files.get(path),
        writeFile: async (path, contents) => {
          writing.open();
          await native.promise;
          files.set(path, contents);
          if (path === queryCachePath(envA, "fresh")) fresh.open();
        },
      });
      const save = yield* queryStore.store
        .save(envA, "key", "payload")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* writing.opened;
      const clear = yield* queryStore
        .clearEnvironment(
          envA,
          Effect.sync(() => files.clear()),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      expect(yield* queryStore.store.load(envA, "key")).toEqual(Option.none());
      yield* queryStore.store.save(envA, "fresh", "saved during the clear");
      native.open();
      yield* Fiber.join(save);
      yield* Fiber.join(clear);
      expect(yield* queryStore.store.load(envA, "key")).toEqual(Option.none());
      yield* fresh.opened;
      expect([...files.keys()]).toEqual([queryCachePath(envA, "fresh")]);
    }),
  );

  it.effect("a record removed during a clear is not written back by a save the clear held", () =>
    Effect.gen(function* () {
      const order = makeCacheClearOrder();
      const written: Array<string> = [];
      const removal = gate();
      const kept = gate();
      const clear = yield* order
        .clear(envA, removal.opened)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.promise(() =>
        order.write(envA, "thread", order.generation(envA), () => written.push("thread")),
      );
      yield* Effect.promise(() =>
        order.write(envA, "kept", order.generation(envA), () => {
          written.push("kept");
          kept.open();
        }),
      );
      order.cancelHeld(envA, "thread");
      removal.open();
      yield* Fiber.join(clear);
      yield* kept.opened;
      expect(written).toEqual(["kept"]);
    }),
  );

  it.effect("a disk read does not replace a result saved and evicted while it ran", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      const reading = gate();
      const native = gate();
      const queryStore = createEnvironmentQueryStore({
        maxEntries: 1,
        readFile: async (path) => {
          const contents = files.get(path);
          if (contents !== undefined) {
            reading.open();
            await native.promise;
          }
          return contents;
        },
        writeFile: async (path, contents) => {
          files.set(path, contents);
        },
      });
      yield* queryStore.store.save(envA, "key", "old");
      yield* queryStore.store.save(envA, "other", "evicts key");
      const load = yield* queryStore.store
        .load(envA, "key")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* reading.opened;
      yield* queryStore.store.save(envA, "key", "new");
      yield* queryStore.store.save(envA, "other", "evicts key again");
      native.open();
      expect(yield* Fiber.join(load)).toEqual(Option.some("new"));
      expect(yield* queryStore.store.load(envA, "key")).toEqual(Option.some("new"));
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
