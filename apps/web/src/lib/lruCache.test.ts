import { describe, expect, it } from "vite-plus/test";
import { addBoundedSetEntry, LRUCache, setBoundedMapEntry } from "./lruCache";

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

describe("bounded Map/Set helpers", () => {
  it("refreshes existing keys and evicts oldest Map entries above cap", () => {
    const map = new Map<string, number>();
    setBoundedMapEntry(map, "a", 1, 2);
    setBoundedMapEntry(map, "b", 2, 2);
    setBoundedMapEntry(map, "a", 10, 2);
    setBoundedMapEntry(map, "c", 3, 2);

    expect([...map.entries()]).toEqual([
      ["a", 10],
      ["c", 3],
    ]);
  });

  it("refreshes existing values and evicts oldest Set entries above cap", () => {
    const set = new Set<string>();
    addBoundedSetEntry(set, "a", 2);
    addBoundedSetEntry(set, "b", 2);
    addBoundedSetEntry(set, "a", 2);
    addBoundedSetEntry(set, "c", 2);

    expect([...set.values()]).toEqual(["a", "c"]);
  });
});
