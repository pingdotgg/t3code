import { describe, expect, it } from "vite-plus/test";
import { pickPrefetchPaths, prefetchOrder } from "./reviewPatchPrefetch";

const lines: Record<string, number> = { big: 3_001 };
const lineCount = (path: string) => lines[path] ?? 10;

describe("prefetchOrder", () => {
  it("reads downward from the file in view, then upward from it", () => {
    expect(prefetchOrder(["a", "b", "c", "d", "e"], "c")).toEqual(["c", "d", "e", "b", "a"]);
    expect(prefetchOrder(["a", "b"], null)).toEqual(["a", "b"]);
    expect(prefetchOrder(["a", "b"], "gone")).toEqual(["a", "b"]);
  });
});

describe("pickPrefetchPaths", () => {
  const base = { order: ["a", "b", "c", "d", "e"], urgent: null, requested: new Set<string>() };

  it("fills only the free read slots", () => {
    expect(pickPrefetchPaths({ ...base, inFlight: 0, lineCount })).toEqual(["a", "b", "c", "d"]);
    expect(pickPrefetchPaths({ ...base, inFlight: 3, lineCount })).toEqual(["a"]);
    expect(pickPrefetchPaths({ ...base, inFlight: 4, lineCount })).toEqual([]);
  });

  it("reads the urgent file even with every slot busy and past every limit", () => {
    expect(pickPrefetchPaths({ ...base, urgent: "big", inFlight: 4, lineCount })).toEqual(["big"]);
    expect(
      pickPrefetchPaths({
        ...base,
        urgent: "a",
        requested: new Set(["a"]),
        inFlight: 4,
        lineCount,
      }),
    ).toEqual([]);
  });

  it("leaves large files and anything past the line budget for later", () => {
    expect(pickPrefetchPaths({ ...base, order: ["big", "a"], inFlight: 0, lineCount })).toEqual([
      "a",
    ]);
    const nearlySpent = (path: string) => (path === "done" ? 49_995 : 10);
    expect(
      pickPrefetchPaths({
        ...base,
        requested: new Set(["done"]),
        inFlight: 0,
        lineCount: nearlySpent,
      }),
    ).toEqual([]);
  });
});
