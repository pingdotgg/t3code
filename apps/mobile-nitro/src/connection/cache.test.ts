import { describe, expect, it } from "@effect/vitest";
import { Persistence } from "@t3tools/client-runtime/platform";
import {
  createEnvironmentQueryStore,
  queryCachePath,
} from "@t3tools/client-runtime/state/environment-query-store";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { clearNitroEnvironmentCache } from "./cacheClear.ts";
import { createImageStore } from "./imageStore.ts";

describe("clearNitroEnvironmentCache", () => {
  it.effect(
    "drains in-flight query writes before removing environment directory and queues fresh saves until removal finishes",
    () =>
      Effect.gen(function* () {
        const env = EnvironmentId.make("nitro-clear-drain");
        const key = "pull-requests";
        const freshKey = "pull-requests-fresh";
        const writeStarted = Promise.withResolvers<void>();
        const releaseWrite = Promise.withResolvers<void>();
        const envRemoveStarted = Promise.withResolvers<void>();
        const releaseEnvRemove = Promise.withResolvers<void>();
        const freshSaveEntered = Promise.withResolvers<void>();
        const events: Array<string> = [];
        const files = new Map<string, string>();
        const envDir = encodeURIComponent(env);
        const queriesDir = `${envDir}/queries`;

        const queryStore = createEnvironmentQueryStore({
          readFile: async (path) => files.get(path),
          writeFile: async (path, contents) => {
            if (path === queryCachePath(env, key)) {
              events.push("write:pre-clear:start");
              writeStarted.resolve();
              await releaseWrite.promise;
              files.set(path, contents);
              events.push("write:pre-clear:end");
              return;
            }
            events.push(`write:${path}`);
            files.set(path, contents);
          },
          removeFiles: async (path) => {
            events.push(`remove:${path}:start`);
            for (const file of files.keys()) {
              if (file === path || file.startsWith(`${path}/`)) files.delete(file);
            }
            events.push(`remove:${path}:end`);
          },
        });

        const preClearSave = yield* Effect.forkChild(queryStore.store.save(env, key, "stale"));
        yield* Effect.promise(() => writeStarted.promise);

        const clearing = yield* Effect.forkChild(
          clearNitroEnvironmentCache(env, {
            clearThreadWrites: () => {
              events.push("clear:threads");
            },
            forgetServerConfig: () => {
              events.push("clear:server-config");
            },
            clearImages: async () => {
              events.push("clear:images");
            },
            clearQueries: (id, afterRemove) => queryStore.clearEnvironment(id, afterRemove),
            removeEnvironmentDir: async (id) => {
              const dir = encodeURIComponent(id);
              events.push(`remove:${dir}:start`);
              envRemoveStarted.resolve();
              await releaseEnvRemove.promise;
              for (const file of files.keys()) {
                if (file === dir || file.startsWith(`${dir}/`)) files.delete(file);
              }
              events.push(`remove:${dir}:end`);
            },
          }),
        );
        yield* Effect.yieldNow;
        yield* Effect.promise(() => Promise.resolve());
        expect(events).toEqual([
          "write:pre-clear:start",
          "clear:threads",
          "clear:server-config",
          "clear:images",
        ]);

        releaseWrite.resolve();
        yield* Effect.promise(() => envRemoveStarted.promise);

        // Fresh save arriving while parent environment directory removal is active must wait.
        const freshSave = yield* Effect.forkChild(
          Effect.suspend(() => {
            freshSaveEntered.resolve();
            return queryStore.store.save(env, freshKey, "fresh");
          }),
        );
        yield* Effect.promise(() => freshSaveEntered.promise);
        yield* Effect.yieldNow;
        yield* Effect.promise(() => Promise.resolve());
        expect(files.has(queryCachePath(env, freshKey))).toBe(false);

        releaseEnvRemove.resolve();
        yield* Fiber.join(preClearSave);
        yield* Fiber.join(clearing);
        yield* Fiber.join(freshSave);

        expect(files.has(queryCachePath(env, key))).toBe(false);
        expect(files.get(queryCachePath(env, freshKey))).toBe(
          JSON.stringify({ key: freshKey, payload: "fresh" }),
        );
        expect(yield* queryStore.store.load(env, freshKey)).toEqual(Option.some("fresh"));
        expect(events).toEqual([
          "write:pre-clear:start",
          "clear:threads",
          "clear:server-config",
          "clear:images",
          "write:pre-clear:end",
          `remove:${queriesDir}:start`,
          `remove:${queriesDir}:end`,
          `remove:${envDir}:start`,
          `remove:${envDir}:end`,
          `write:${queryCachePath(env, freshKey)}`,
        ]);
      }),
  );

  it.effect(
    "still removes the parent environment directory and fails with typed ConnectionPersistenceError when queries removal fails",
    () =>
      Effect.gen(function* () {
        const env = EnvironmentId.make("nitro-clear-failure");
        const envDir = encodeURIComponent(env);
        const queriesDir = `${envDir}/queries`;
        const removedPaths: Array<string> = [];

        const queryStore = createEnvironmentQueryStore({
          readFile: async () => undefined,
          writeFile: async () => {},
          removeFiles: async (path) => {
            removedPaths.push(path);
            throw new Error("queries remove failed");
          },
        });

        const exit = yield* Effect.exit(
          clearNitroEnvironmentCache(env, {
            clearThreadWrites: () => {},
            forgetServerConfig: () => {},
            clearImages: async () => {},
            clearQueries: (id, afterRemove) => queryStore.clearEnvironment(id, afterRemove),
            removeEnvironmentDir: async (id) => {
              removedPaths.push(encodeURIComponent(id));
            },
          }),
        );

        expect(removedPaths).toEqual([queriesDir, envDir]);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.hasDies(exit.cause)).toBe(false);
          const error = Cause.squash(exit.cause);
          expect(error).toBeInstanceOf(Persistence.ConnectionPersistenceError);
          expect((error as Persistence.ConnectionPersistenceError).operation).toBe(
            "clear-environment",
          );
        }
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
