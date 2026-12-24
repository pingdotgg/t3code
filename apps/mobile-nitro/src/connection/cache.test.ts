import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { createNitroHtmlRenderCacheStore, htmlRenderDocumentPath } from "./htmlRenderCache.ts";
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

describe("createNitroHtmlRenderCacheStore", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const validHtml =
    '<!doctype html><html><head><style id="t3-theme"></style></head><body>ok</body></html>';

  it("persists across reopen, evicts LRU files on cap, and clears per environment", async () => {
    const files = new Map<string, string>();
    let now = 1_000;
    const makeBackend = () => ({
      readFile: async (path: string) => files.get(path),
      writeFile: async (path: string, contents: string) => {
        files.set(path, contents);
      },
      removeFiles: async (path: string) => {
        for (const key of files.keys()) {
          if (key === path || key.startsWith(`${path}/`)) {
            files.delete(key);
          }
        }
      },
      load: async (url: string) => ({
        html: `${validHtml}<!--${url}-->`,
        bytes: validHtml.length + url.length + 7,
      }),
      now: () => now,
      maxEntriesPerEnvironment: 2,
      maxBytesPerEnvironment: 300,
    });

    const first = createNitroHtmlRenderCacheStore(makeBackend());
    const firstHtml = await first.cache.cacheFromUrl(
      { environmentId: envA, attachmentId: "att-1" },
      "https://a.test/1",
    );
    await first.cache.flush();
    expect(firstHtml).toBe(`${validHtml}<!--https://a.test/1-->`);

    const reopened = createNitroHtmlRenderCacheStore(makeBackend());
    expect(await reopened.cache.get({ environmentId: envA, attachmentId: "att-1" })).toBe(
      firstHtml,
    );

    now += 100;
    await reopened.cache.cacheFromUrl(
      { environmentId: envA, attachmentId: "att-2" },
      "https://a.test/2",
    );
    await reopened.cache.flush();
    now += 100;
    await reopened.cache.cacheFromUrl(
      { environmentId: envA, attachmentId: "att-3" },
      "https://a.test/3",
    );
    await reopened.cache.flush();

    expect(files.has(htmlRenderDocumentPath(envA, "att-1"))).toBe(false);
    expect(files.has(htmlRenderDocumentPath(envA, "att-2"))).toBe(true);
    expect(files.has(htmlRenderDocumentPath(envA, "att-3"))).toBe(true);

    await reopened.cache.cacheFromUrl(
      { environmentId: envB, attachmentId: "att-b" },
      "https://b.test/1",
    );
    await reopened.cache.flush();
    await reopened.clearEnvironment(envA);

    expect(await reopened.cache.get({ environmentId: envA, attachmentId: "att-2" })).toBeNull();
    expect(await reopened.cache.get({ environmentId: envB, attachmentId: "att-b" })).toBe(
      `${validHtml}<!--https://b.test/1-->`,
    );
    void now;
  });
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
