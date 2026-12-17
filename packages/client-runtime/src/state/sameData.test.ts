import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { sameData } from "./sameData.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);

describe("sameData", () => {
  it.each([
    ["equal nested rows", { a: [1, { b: "x" }], c: null }, { a: [1, { b: "x" }], c: null }, true],
    ["a changed leaf", { a: [1, { b: "x" }] }, { a: [1, { b: "y" }] }, false],
    ["a missing field and an undefined one", { a: 1, b: undefined }, { a: 1 }, true],
    ["an added field", { a: 1 }, { a: 1, b: 2 }, false],
    ["an added field named like an inherited one", {}, { constructor: false }, false],
    ["equal dates", { at: at("2026-01-01T00:00:00Z") }, { at: at("2026-01-01T00:00:00Z") }, true],
    [
      "different dates",
      { at: at("2026-01-01T00:00:00Z") },
      { at: at("2026-01-02T00:00:00Z") },
      false,
    ],
    ["an array and an object", { a: [] }, { a: {} }, false],
    ["null and an object", { a: null }, { a: {} }, false],
  ])("%s", (_, left, right, expected) => {
    expect(sameData(left, right)).toBe(expected);
    expect(sameData(right, left)).toBe(expected);
  });
});
