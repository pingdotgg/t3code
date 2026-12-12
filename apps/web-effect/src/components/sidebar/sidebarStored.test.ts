import { assert, describe, it } from "@effect/vitest";
import { AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { minWidthOf, StoredSidebarWidth } from "./sidebarStored.ts";

describe("sidebar width", () => {
  it("keeps room for rem-sized content at a larger interface font", () => {
    assert.strictEqual(minWidthOf(222, 20), 260);
    assert.strictEqual(minWidthOf(222, 12), 222);
    assert.strictEqual(minWidthOf(0, 16), 208);
  });
});

describe("sidebar storage", () => {
  it("reads the width apps/web saved, under its key", () => {
    const values = new Map([["chat_thread_sidebar_width", "312"]]);
    vi.stubGlobal("window", {
      localStorage: {
        get length() {
          return values.size;
        },
        key: () => null,
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
        removeItem: (key: string) => void values.delete(key),
        clear: () => values.clear(),
      },
    });
    try {
      assert.strictEqual(AtomRegistry.make().get(StoredSidebarWidth.atom), 312);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
