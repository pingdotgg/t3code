import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import {
  createHtmlRenderCache,
  createHtmlRenderLoader,
  extractHistoryItemsHtmlRenders,
  extractThreadHtmlRenders,
  HTML_RENDER_CACHE_MAX_ENTRY_BYTES,
  htmlRenderCacheKey,
  isValidCachedHtmlRender,
  type HtmlRenderCacheStorage,
} from "./htmlRenderCache.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const VALID_HTML =
  '<!doctype html><html><head><style id="t3-theme"></style></head><body>ok</body></html>';

function makeStorageFixture() {
  const stored = new Map<
    string,
    { readonly html: string; readonly bytes: number; readonly updatedAt: number }
  >();
  const storage: HtmlRenderCacheStorage = {
    get: async (target) =>
      stored.get(htmlRenderCacheKey(target.environmentId, target.attachmentId))?.html ?? null,
    put: async (target, html, bytes, updatedAt) => {
      stored.set(htmlRenderCacheKey(target.environmentId, target.attachmentId), {
        html,
        bytes,
        updatedAt,
      });
    },
    clearEnvironment: async (environmentId) => {
      for (const key of stored.keys()) {
        if (key.startsWith(`${environmentId}:`)) stored.delete(key);
      }
    },
    clearAll: async () => {
      stored.clear();
    },
  };
  return { stored, storage };
}

describe("htmlRenderCache", () => {
  it("loads lazily from persistent storage, promotes to memory LRU, and bounds memory caps", async () => {
    const { stored, storage } = makeStorageFixture();
    const getSpy = vi.fn(storage.get);
    const cache = createHtmlRenderCache({
      storage: { ...storage, get: getSpy },
      load: createHtmlRenderLoader({
        fetch: async () =>
          new Response(VALID_HTML, { headers: { "content-type": "text/html; charset=utf-8" } }),
      }),
      maxMemoryEntries: 2,
      maxMemoryBytes: 256,
    });
    const html1 = `${VALID_HTML}<!--1-->`;
    const html2 = `${VALID_HTML}<!--2-->`;
    const html3 = `${VALID_HTML}<!--3-->`;
    await storage.put({ environmentId: envA, attachmentId: "a1" }, html1, html1.length, 1);
    await storage.put({ environmentId: envA, attachmentId: "a2" }, html2, html2.length, 2);
    await storage.put({ environmentId: envA, attachmentId: "a3" }, html3, html3.length, 3);

    expect(cache.peek({ environmentId: envA, attachmentId: "a1" })).toBeNull();
    expect(await cache.get({ environmentId: envA, attachmentId: "a1" })).toBe(html1);
    expect(await cache.get({ environmentId: envA, attachmentId: "a1" })).toBe(html1);
    expect(getSpy).toHaveBeenCalledTimes(1);

    await cache.get({ environmentId: envA, attachmentId: "a2" });
    await cache.get({ environmentId: envA, attachmentId: "a3" });
    expect(cache.peek({ environmentId: envA, attachmentId: "a1" })).toBeNull();
    expect(cache.peek({ environmentId: envA, attachmentId: "a2" })).toBe(html2);
    expect(cache.peek({ environmentId: envA, attachmentId: "a3" })).toBe(html3);

    // Entries larger than maxMemoryBytes still persist in storage without evicting RAM.
    const bigHtml = `${VALID_HTML}${"x".repeat(300)}`;
    const bigCache = createHtmlRenderCache({
      storage,
      load: createHtmlRenderLoader({
        fetch: async () => new Response(bigHtml, { headers: { "content-type": "text/html" } }),
      }),
      maxMemoryEntries: 2,
      maxMemoryBytes: 256,
    });
    expect(
      await bigCache.cacheFromUrl(
        { environmentId: envA, attachmentId: "big" },
        "https://a.test/big.html",
      ),
    ).toBe(bigHtml);
    await bigCache.flush();
    expect(bigCache.peek({ environmentId: envA, attachmentId: "big" })).toBeNull();
    expect(stored.get(htmlRenderCacheKey(envA, "big"))?.html).toBe(bigHtml);
  });

  it("deduplicates concurrent reads and fetches", async () => {
    const { storage } = makeStorageFixture();
    const getSpy = vi.fn(
      async (target: { readonly environmentId: EnvironmentId; readonly attachmentId: string }) => {
        await Promise.resolve();
        return `${VALID_HTML}<!--${target.attachmentId}-->`;
      },
    );
    const fetchSpy = vi.fn(async () => {
      await Promise.resolve();
      return new Response(VALID_HTML, { headers: { "content-type": "text/html" } });
    });
    const cache = createHtmlRenderCache({
      storage: { ...storage, get: getSpy },
      load: createHtmlRenderLoader({ fetch: fetchSpy }),
    });
    const [r1, r2] = await Promise.all([
      cache.get({ environmentId: envA, attachmentId: "read-1" }),
      cache.get({ environmentId: envA, attachmentId: "read-1" }),
    ]);
    expect(r1).toBe(r2);
    expect(getSpy).toHaveBeenCalledTimes(1);

    const [f1, f2] = await Promise.all([
      cache.cacheFromUrl({ environmentId: envA, attachmentId: "fetch-1" }, "https://a.test/1"),
      cache.cacheFromUrl({ environmentId: envA, attachmentId: "fetch-1" }, "https://a.test/1"),
    ]);
    expect(f1).toBe(VALID_HTML);
    expect(f2).toBe(VALID_HTML);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects non-HTML, login/error pages without bootstrap, and oversized responses", async () => {
    const loader = createHtmlRenderLoader({
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("json")) {
          return new Response("{}", { headers: { "content-type": "application/json" } });
        }
        if (url.includes("status")) {
          return new Response(VALID_HTML, {
            status: 403,
            headers: { "content-type": "text/html" },
          });
        }
        if (url.includes("login")) {
          return new Response("<html><body>Sign in</body></html>", {
            headers: { "content-type": "text/html" },
          });
        }
        if (url.includes("header-too-big")) {
          return new Response(VALID_HTML, {
            headers: {
              "content-type": "text/html",
              "content-length": String(HTML_RENDER_CACHE_MAX_ENTRY_BYTES + 1),
            },
          });
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(VALID_HTML));
              controller.enqueue(new Uint8Array(64));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/html" } },
        );
      },
      maxEntryBytes: VALID_HTML.length + 10,
    });
    const controller = new AbortController();
    expect(await loader("https://a.test/json", controller.signal)).toBeNull();
    expect(await loader("https://a.test/status", controller.signal)).toBeNull();
    expect(await loader("https://a.test/login", controller.signal)).toBeNull();
    expect(await loader("https://a.test/header-too-big", controller.signal)).toBeNull();
    expect(await loader("https://a.test/stream-too-big", controller.signal)).toBeNull();
    expect(isValidCachedHtmlRender("")).toBe(false);
    expect(isValidCachedHtmlRender(VALID_HTML)).toBe(true);
  });

  it("aborts and discards in-flight fetches on clearEnvironment and clearAll", async () => {
    const { stored, storage } = makeStorageFixture();
    let releaseFetch!: () => void;
    const startedFetch = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let aborted = false;
    let resolveLoad!: (value: { readonly html: string; readonly bytes: number } | null) => void;
    const cache = createHtmlRenderCache({
      storage,
      load: (url, signal) => {
        if (url.includes("b.test")) {
          return Promise.resolve({ html: VALID_HTML, bytes: VALID_HTML.length });
        }
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
          resolveLoad = resolve;
          releaseFetch();
        });
      },
    });
    const inflight = cache.cacheFromUrl(
      { environmentId: envA, attachmentId: "slow" },
      "https://a.test/slow",
    );
    await startedFetch;
    await cache
      .cacheFromUrl({ environmentId: envB, attachmentId: "keep" }, "https://b.test/keep")
      .catch(() => null);

    const clearing = cache.clearEnvironment(envA);
    expect(aborted).toBe(true);
    resolveLoad({ html: VALID_HTML, bytes: VALID_HTML.length });
    await clearing;
    expect(await inflight).toBeNull();
    await cache.flush();
    expect(stored.has(htmlRenderCacheKey(envA, "slow"))).toBe(false);

    await storage.put(
      { environmentId: envB, attachmentId: "keep" },
      VALID_HTML,
      VALID_HTML.length,
      1,
    );
    await cache.clearAll();
    expect(stored.size).toBe(0);
  });

  it("extracts completed thread html renders newest-first and deduplicated", () => {
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
    const item = (
      id: string,
      attachmentId: string,
      status: "completed" | "running" = "completed",
    ): OrchestrationV2TurnItem => ({
      id: TurnItemId.make(id),
      threadId: ThreadId.make("t1"),
      runId: RunId.make("r1"),
      ordinal: 1,
      type: "dynamic_tool",
      status,
      title: null,
      toolName: "t3-code.html_render",
      input: {},
      output: { htmlRender: { attachmentId, title: attachmentId, height: 300 } },
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      startedAt: now,
      updatedAt: now,
      completedAt: status === "completed" ? now : null,
    });
    const visible = [
      { item: item("i1", "att-1") },
      { item: item("i2", "att-2", "running") },
      { item: item("i3", "att-3") },
    ];
    const refs = extractThreadHtmlRenders({
      visibleTurnItems: visible,
      turnItems: [item("i1", "att-1"), item("i4", "att-4")],
    });
    expect(refs.map((ref) => ref.attachmentId)).toEqual(["att-4", "att-3", "att-1"]);
    expect(extractHistoryItemsHtmlRenders(visible).map((ref) => ref.attachmentId)).toEqual([
      "att-3",
      "att-1",
    ]);
  });
});
