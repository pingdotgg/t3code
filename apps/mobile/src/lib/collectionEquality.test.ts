import { describe, expect, it } from "vite-plus/test";

import { keepSameMap, keepSameSet } from "./collectionEquality";

describe("keepSameSet", () => {
  it("keeps the previous set while its values match in any order", () => {
    const previous = new Set(["a", "b"]);

    expect(keepSameSet(previous, new Set(["b", "a"]))).toBe(previous);
    expect(keepSameSet(previous, new Set(["a", "c"]))).toEqual(new Set(["a", "c"]));
    expect(keepSameSet(undefined, previous)).toBe(previous);
  });
});

describe("keepSameMap", () => {
  it("keeps the previous map only while every key holds the identical value", () => {
    const label = { text: "Desk" };
    const previous = new Map([["env", label]]);

    expect(keepSameMap(previous, new Map([["env", label]]))).toBe(previous);
    expect(keepSameMap(previous, new Map([["env", { text: "Desk" }]]))).not.toBe(previous);
  });

  it("tells a key holding undefined from a missing one", () => {
    const previous = new Map<string, string | undefined>([["a", undefined]]);

    expect(keepSameMap(previous, new Map([["b", undefined]]))).not.toBe(previous);
  });
});
