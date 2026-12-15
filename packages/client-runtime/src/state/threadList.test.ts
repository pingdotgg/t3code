import { expect, it } from "vite-plus/test";

import { sortedAheadOf } from "./threadList.ts";

it("sortedAheadOf tells a reorder from rows shown or hidden around the key", () => {
  const rows = ["a", "b", "open", "c"];
  expect(sortedAheadOf(rows, ["open", "a", "b", "c"], "open")).toBe(true);
  expect(sortedAheadOf(rows, ["a", "x", "y", "b", "open", "c"], "open")).toBe(false);
  expect(sortedAheadOf(rows, ["b", "open", "c"], "open")).toBe(false);
  expect(sortedAheadOf(rows, ["a", "b", "c", "open"], "open")).toBe(false);
  expect(sortedAheadOf(rows, ["a", "b", "c"], "open")).toBe(false);
});
