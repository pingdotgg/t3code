import { describe, expect, it } from "vite-plus/test";
import { LRUCache } from "./lruCache";

describe("LRUCache", () => {
  it("promotes on get and evicts least recently used", () => {
    const cache = new LRUCache<string>(2, 1_000);
    cache.set("a", "A", 10);
    cache.set("b", "B", 10);
    expect(cache.get("a")).toBe("A");

    cache.set("c", "C", 10);
    expect(cache.get("a")).toBe("A");
    expect(cache.get("b")).toBeNull();
    expect(cache.get("c")).toBe("C");
  });

  it("does not resurrect a stale value when its replacement exceeds the budget", () => {
    const cache = new LRUCache<string>(2, 10);
    cache.set("a", "A", 5);
    cache.set("b", "B", 5);
    expect(cache.peek("a")).toBe("A");
    cache.set("c", "C", 5);
    expect(cache.peek("a")).toBeNull();
    cache.set("b", "too large", 11);
    expect(cache.peek("b")).toBeNull();
    expect(cache.peek("c")).toBe("C");
  });

  it("evicts by memory budget", () => {
    const cache = new LRUCache<string>(10, 25);
    cache.set("a", "A", 10);
    cache.set("b", "B", 10);
    cache.set("c", "C", 10);

    expect(cache.get("a")).toBeNull();
    expect(cache.get("b")).toBe("B");
    expect(cache.get("c")).toBe("C");
  });
});
