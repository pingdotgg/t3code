import { describe, expect, it } from "vite-plus/test";

import {
  createForgottenProvisionStore,
  FORGOTTEN_PROVISIONS_STORAGE_KEY,
} from "./forgottenProvisions.ts";
import type { ProvisionStorage } from "./storage.ts";

function memoryStorage(seed?: Record<string, string>) {
  const records = new Map<string, string>(Object.entries(seed ?? {}));
  const storage: ProvisionStorage = {
    getItem: (key) => records.get(key) ?? null,
    setItem: (key, value) => {
      records.set(key, value);
    },
    removeItem: (key) => {
      records.delete(key);
    },
  };
  return { records, storage };
}

describe("createForgottenProvisionStore", () => {
  it("keeps what was forgotten across stores and ignores storage it cannot read", () => {
    const { records, storage } = memoryStorage();
    const store = createForgottenProvisionStore(storage);
    expect([...store.ids()]).toEqual([]);
    expect([...store.forget("request-1")]).toEqual(["request-1"]);
    expect([...store.forget("request-2")]).toEqual(["request-1", "request-2"]);
    expect([...createForgottenProvisionStore(storage).ids()]).toEqual(["request-1", "request-2"]);

    records.set(FORGOTTEN_PROVISIONS_STORAGE_KEY, "{not json");
    expect([...store.ids()]).toEqual([]);
  });

  it("reads storage that fills after the store was made", () => {
    const { records, storage } = memoryStorage();
    const store = createForgottenProvisionStore(storage);
    records.set(FORGOTTEN_PROVISIONS_STORAGE_KEY, JSON.stringify(["request-1"]));
    expect([...store.ids()]).toEqual(["request-1"]);
  });
});
