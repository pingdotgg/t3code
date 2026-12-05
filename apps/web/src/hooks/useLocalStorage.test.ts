import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function createStorage(overrides: Partial<Storage> = {}): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
    ...overrides,
  };
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
});

describe("local storage errors", () => {
  it("retries when access to browser storage becomes available", async () => {
    const storage = createStorage();
    storage.setItem("read-key", JSON.stringify("saved value"));
    let blocked = true;
    vi.stubGlobal("window", {
      get localStorage() {
        if (blocked) throw new Error("storage unavailable");
        return storage;
      },
    });
    const { getLocalStorageItem, LocalStorageOperationError } = await import("./useLocalStorage");

    expect(() => getLocalStorageItem("read-key", Schema.String)).toThrow(
      LocalStorageOperationError,
    );
    blocked = false;
    expect(getLocalStorageItem("read-key", Schema.String)).toBe("saved value");
  });

  it("shares window listeners across keys and detaches when the last subscriber unsubscribes", async () => {
    const storage = createStorage();
    const listeners = new Map<string, Set<EventListener>>();
    const mockWindow = {
      localStorage: storage,
      addEventListener: (type: string, listener: EventListener) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        listeners.get(type)?.delete(listener);
      },
      dispatchEvent: (event: Event) => {
        for (const listener of Array.from(listeners.get(event.type) ?? [])) {
          listener(event);
        }
        return true;
      },
    };
    vi.stubGlobal("window", mockWindow);
    const { subscribeLocalStorageKey, writeLocalStorageValue } = await import("./useLocalStorage");

    let alphaA = 0;
    let alphaB = 0;
    let beta = 0;
    const unsubAlphaA = subscribeLocalStorageKey("alpha", () => {
      alphaA += 1;
    });
    const unsubAlphaB = subscribeLocalStorageKey("alpha", () => {
      alphaB += 1;
    });
    const unsubBeta = subscribeLocalStorageKey("beta", () => {
      beta += 1;
    });

    expect(listeners.get("storage")?.size).toBe(1);
    expect(listeners.get("t3code:local_storage_change")?.size).toBe(1);

    writeLocalStorageValue("alpha", "one", "", Schema.String);
    expect([alphaA, alphaB, beta]).toEqual([1, 1, 0]);

    mockWindow.dispatchEvent({ type: "storage", key: null } as unknown as Event);
    expect([alphaA, alphaB, beta]).toEqual([2, 2, 1]);

    unsubAlphaA();
    unsubAlphaB();
    expect(listeners.get("storage")?.size).toBe(1);
    unsubBeta();
    expect(listeners.get("storage")?.size).toBe(0);
    expect(listeners.get("t3code:local_storage_change")?.size).toBe(0);
  });
});
