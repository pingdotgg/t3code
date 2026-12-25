import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { afterEach, expect, it, vi } from "vite-plus/test";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

function stubIndexedDb(outcomes: ReadonlyArray<"success" | "error" | "blocked">) {
  const puts: string[] = [];
  const database = Object.assign(new EventTarget(), {
    objectStoreNames: { contains: () => true, [Symbol.iterator]: [][Symbol.iterator] },
    transaction: () => {
      const transaction = new EventTarget();
      return Object.assign(transaction, {
        objectStore: () => ({
          getAll: () => {
            queueMicrotask(() => transaction.dispatchEvent(new Event("complete")));
            return { result: [] };
          },
          put: (_entry: unknown, key: string) => {
            puts.push(key);
            queueMicrotask(() => transaction.dispatchEvent(new Event("complete")));
          },
        }),
      });
    },
  });
  const requests: Array<EventTarget & { result: unknown; error: unknown }> = [];
  const open = vi.fn(() => {
    const request = Object.assign(new EventTarget(), { result: database, error: null });
    const outcome = outcomes[requests.length];
    requests.push(request);
    if (outcome) queueMicrotask(() => request.dispatchEvent(new Event(outcome)));
    return request;
  });
  vi.stubGlobal("indexedDB", { open });
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }),
    ),
  );
  return { open, requests, puts };
}

async function cacheIcon(
  cache: typeof import("./projectFaviconCache").projectFaviconCache,
  cwd: string,
) {
  const target = { environmentId: EnvironmentId.make("env"), cwd };
  await cache.resolve(target, `http://localhost/${cwd}.png`, new AbortController().signal);
  await cache.flush();
}

it("reopens the database after a failed open", async () => {
  const { open, puts } = stubIndexedDb(["error", "success"]);
  const { projectFaviconCache } = await import("./projectFaviconCache");

  await projectFaviconCache.hydrate();
  await cacheIcon(projectFaviconCache, "a");
  expect(open).toHaveBeenCalledTimes(2);
  expect(puts).toHaveLength(1);
});

it("uses a blocked open once it succeeds instead of opening another", async () => {
  const { open, requests, puts } = stubIndexedDb(["blocked"]);
  const { projectFaviconCache } = await import("./projectFaviconCache");

  await projectFaviconCache.hydrate();
  await cacheIcon(projectFaviconCache, "a");

  requests[0]!.dispatchEvent(new Event("success"));
  await cacheIcon(projectFaviconCache, "b");
  expect(open).toHaveBeenCalledOnce();
  expect(puts).toHaveLength(1);
});
