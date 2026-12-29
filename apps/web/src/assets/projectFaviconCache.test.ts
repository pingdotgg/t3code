import { createProjectFaviconCache } from "@t3tools/client-runtime/project-favicon-cache";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createIndexedDbProjectFaviconStorage } from "./projectFaviconCache";

const target = { environmentId: EnvironmentId.make("env-a"), cwd: "/workspace" };
const otherTarget = { environmentId: EnvironmentId.make("env-b"), cwd: "/other" };
const url = "https://remote.test/api/assets/token-a/v1-icon.svg";
const image = "data:image/png;base64,aWNvbg==";
const signal = () => new AbortController().signal;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function installFakeIndexedDb() {
  const storeData = new Map<string, unknown>();
  const makeRequest = <A>(run: () => A) => {
    const request = Object.assign(new EventTarget(), {
      result: undefined as A | undefined,
      error: null as DOMException | null,
    });
    queueMicrotask(() => {
      request.result = run();
      request.dispatchEvent(new Event("success"));
    });
    return request;
  };
  const makeDatabase = () =>
    Object.assign(new EventTarget(), {
      objectStoreNames: { contains: () => true, [Symbol.iterator]: () => ["images"].values() },
      close: vi.fn(),
      transaction: () => {
        const tx = Object.assign(new EventTarget(), { error: null as DOMException | null });
        let pending = 0;
        let scheduled = false;
        const scheduleComplete = () => {
          if (scheduled || pending > 0) return;
          scheduled = true;
          queueMicrotask(() => {
            if (pending > 0) {
              scheduled = false;
              return;
            }
            tx.dispatchEvent(new Event("complete"));
          });
        };
        const track = <A>(run: () => A) => {
          pending += 1;
          const request = Object.assign(new EventTarget(), {
            result: undefined as A | undefined,
            error: null as DOMException | null,
          });
          queueMicrotask(() => {
            request.result = run();
            request.dispatchEvent(new Event("success"));
            pending -= 1;
            scheduleComplete();
          });
          return request;
        };
        const objectStore = () => ({
          getAll: () => track(() => [...storeData.values()]),
          get: (key: string) => track(() => storeData.get(key)),
          put: (value: unknown, key: string) => track(() => void storeData.set(key, value)),
          delete: (key: string) => track(() => void storeData.delete(key)),
          clear: () => track(() => void storeData.clear()),
          openCursor: () => {
            const entries = [...storeData.entries()];
            let index = 0;
            const request = Object.assign(new EventTarget(), {
              result: null as {
                key: string;
                value: unknown;
                delete: () => void;
                continue: () => void;
              } | null,
              error: null as DOMException | null,
            });
            const step = () => {
              pending += 1;
              queueMicrotask(() => {
                if (index >= entries.length) {
                  request.result = null;
                } else {
                  const [key, value] = entries[index++]!;
                  request.result = {
                    key,
                    value,
                    delete: () => {
                      storeData.delete(key);
                    },
                    continue: step,
                  };
                }
                request.dispatchEvent(new Event("success"));
                pending -= 1;
                scheduleComplete();
              });
            };
            step();
            return request;
          },
        });
        return Object.assign(tx, { objectStore });
      },
    }) as unknown as IDBDatabase;

  vi.stubGlobal("indexedDB", {
    open: () => makeRequest(makeDatabase),
  });
  return { storeData };
}

class FakeBroadcastChannel extends EventTarget {
  static channels = new Set<FakeBroadcastChannel>();
  readonly name: string;

  constructor(name: string) {
    super();
    this.name = name;
    FakeBroadcastChannel.channels.add(this);
  }

  postMessage(data: unknown) {
    for (const peer of FakeBroadcastChannel.channels) {
      if (peer !== this && peer.name === this.name) {
        peer.dispatchEvent(new MessageEvent("message", { data }));
      }
    }
  }

  close() {
    FakeBroadcastChannel.channels.delete(this);
  }
}

afterEach(() => {
  FakeBroadcastChannel.channels.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("browser IndexedDB project favicon cache", () => {
  it("prevents another tab's in-flight load from resurrecting a cleared environment or clearAll", async () => {
    installFakeIndexedDb();
    vi.stubGlobal("BroadcastChannel", undefined);

    const loadStarted = deferred();
    const releaseLoad = deferred<string | null>();
    const tabA = createProjectFaviconCache({
      storage: createIndexedDbProjectFaviconStorage(),
      load: async () => image,
    });
    const tabB = createProjectFaviconCache({
      storage: createIndexedDbProjectFaviconStorage(),
      load: async (requestedUrl) => {
        if (requestedUrl === url) {
          loadStarted.resolve();
          return await releaseLoad.promise;
        }
        return image;
      },
    });

    await tabB.resolve(otherTarget, url.replace("v1", "v2"), signal());
    await tabB.flush();

    const inFlight = tabB.resolve(target, url, signal());
    await loadStarted.promise;

    await tabA.clearEnvironment(target.environmentId);

    releaseLoad.resolve(image);
    await inFlight;
    await tabB.flush();

    expect(tabB.peek(target)).toBeNull();

    const tabAfterEnvClear = createProjectFaviconCache({
      storage: createIndexedDbProjectFaviconStorage(),
      load: async () => image,
    });
    expect(await tabAfterEnvClear.resolve(target, null, signal())).toBeNull();
    expect(await tabAfterEnvClear.resolve(otherTarget, null, signal())).toBe(image);

    // Also verify clearAll prevents resurrection from an in-flight resolve on another tab.
    const loadAllStarted = deferred();
    const releaseLoadAll = deferred<string | null>();
    const tabC = createProjectFaviconCache({
      storage: createIndexedDbProjectFaviconStorage(),
      load: async () => {
        loadAllStarted.resolve();
        return await releaseLoadAll.promise;
      },
    });

    const inFlightAll = tabC.resolve(otherTarget, url.replace("v1", "v3"), signal());
    await loadAllStarted.promise;
    await tabA.clearAll();
    releaseLoadAll.resolve(image);
    await inFlightAll;
    await tabC.flush();

    const tabAfterClearAll = createProjectFaviconCache({
      storage: createIndexedDbProjectFaviconStorage(),
      load: async () => image,
    });
    expect(await tabAfterClearAll.resolve(otherTarget, null, signal())).toBeNull();
  });

  it("propagates clears to other open tabs via BroadcastChannel", async () => {
    installFakeIndexedDb();
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

    const loadStarted = deferred();
    const releaseLoad = deferred<string | null>();
    const tabA = createProjectFaviconCache({
      storage: createIndexedDbProjectFaviconStorage(),
      load: async () => image,
    });
    const tabB = createProjectFaviconCache({
      storage: createIndexedDbProjectFaviconStorage(),
      load: async (requestedUrl) => {
        if (requestedUrl === url.replace("v1", "v2")) {
          loadStarted.resolve();
          return await releaseLoad.promise;
        }
        return image;
      },
    });

    await tabB.resolve(target, url, signal());
    await tabB.flush();
    expect(tabB.peek(target)).toBe(image);

    const updating = tabB.resolve(target, url.replace("v1", "v2"), signal());
    await loadStarted.promise;

    await tabA.clearEnvironment(target.environmentId);
    expect(tabB.peek(target)).toBeNull();

    releaseLoad.resolve(image);
    expect(await updating).toBeNull();
    await tabB.flush();
    expect(tabB.peek(target)).toBeNull();
  });
});
