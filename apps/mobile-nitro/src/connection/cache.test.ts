import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { createNitroHtmlRenderCacheStore, htmlRenderDocumentPath } from "./htmlRenderCache.ts";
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
