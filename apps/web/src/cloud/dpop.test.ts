import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { layer, loadOrCreateProofKey } from "./dpop";

function stubGlobalValue(name: string, value: unknown): Disposable {
  const existed = Object.prototype.hasOwnProperty.call(globalThis, name);
  const previous = Reflect.get(globalThis, name);
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value,
  });
  return {
    [Symbol.dispose]: () => {
      if (existed) {
        Object.defineProperty(globalThis, name, {
          configurable: true,
          writable: true,
          value: previous,
        });
      } else {
        Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function createInMemoryIndexedDb() {
  const store = new Map<string, unknown>();

  const makeRequest = <T>(run: () => T) => {
    const listeners = new Map<string, Array<() => void>>();
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      addEventListener(event: string, listener: () => void) {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
      },
    };
    queueMicrotask(() => {
      try {
        req.result = run();
        for (const fn of listeners.get("success") ?? []) fn();
      } catch (err) {
        req.error = err as DOMException;
        for (const fn of listeners.get("error") ?? []) fn();
      }
    });
    return req;
  };

  const makeTransaction = () => {
    const listeners = new Map<string, Array<() => void>>();
    const tx = {
      error: null as DOMException | null,
      addEventListener(event: string, listener: () => void) {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
      },
      objectStore() {
        return {
          get(key: string) {
            return makeRequest(() => store.get(key));
          },
          put(value: unknown, key: string) {
            store.set(key, value);
            queueMicrotask(() => {
              for (const fn of listeners.get("complete") ?? []) fn();
            });
          },
        };
      },
    };
    return tx;
  };

  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: vi.fn(),
    transaction: () => makeTransaction(),
    close: vi.fn(),
  };

  return {
    store,
    indexedDB: {
      open: () => makeRequest(() => db),
    },
  };
}

describe("dpop loadOrCreateProofKey", () => {
  it.effect(
    "serializes initial key generation across concurrent callers using navigator.locks",
    () =>
      Effect.gen(function* () {
        const { store, indexedDB } = createInMemoryIndexedDb();
        using _idb = stubGlobalValue("indexedDB", indexedDB);

        let lockChain = Promise.resolve();
        const requestLock = vi.fn(
          async <T>(_name: string, callback: () => Promise<T>): Promise<T> => {
            const prev = lockChain;
            let release!: () => void;
            lockChain = new Promise<void>((resolve) => {
              release = resolve;
            });
            await prev;
            try {
              return await callback();
            } finally {
              release();
            }
          },
        );
        using _nav = stubGlobalValue("navigator", { locks: { request: requestLock } });
        using generateSpy = vi.spyOn(crypto.subtle, "generateKey");

        const [first, second] = yield* Effect.all(
          [loadOrCreateProofKey(), loadOrCreateProofKey()],
          { concurrency: "unbounded" },
        );

        expect(requestLock).toHaveBeenCalledTimes(2);
        expect(requestLock.mock.calls.every(([name]) => name === "t3code:dpop-keygen")).toBe(true);
        expect(generateSpy).toHaveBeenCalledTimes(1);
        expect(first.publicJwk).toEqual(second.publicJwk);
        expect(store.size).toBe(1);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("falls back gracefully when navigator.locks is unavailable", () =>
    Effect.gen(function* () {
      const { indexedDB } = createInMemoryIndexedDb();
      using _idb = stubGlobalValue("indexedDB", indexedDB);
      using _nav = stubGlobalValue("navigator", {});

      const key = yield* loadOrCreateProofKey();
      expect(key.publicJwk.kty).toBe("EC");
      expect(key.publicJwk.crv).toBe("P-256");
    }).pipe(Effect.provide(layer)),
  );
});
