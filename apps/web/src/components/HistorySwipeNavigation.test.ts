import { describe, expect, it } from "vite-plus/test";

import { adjacentProjectScope, projectPickerOrder } from "./sidebar/projectSwipe";
import { isMomentumTail } from "./HistorySwipeNavigation";

describe("isMomentumTail", () => {
  it.each([
    ["steady momentum decay", [40, 37, 34, 31.3, 28.8], true],
    ["fingers still moving", [12, 18, 9, 15, 11], false],
  ])("%s", (_name, deltas, expected) => {
    expect(isMomentumTail(deltas)).toBe(expected);
  });
});

it("swipes through a temporary group once at its first member and stops at both ends", () => {
  const scratch = { projectKey: "scratch", isScratch: true as const, pinned: false };
  const regular = ["a", "b", "c"].map((projectKey) => ({ projectKey, pinned: false }));
  const projects = projectPickerOrder([scratch, ...regular]);
  const group = ["c", "a"];
  const stops = [[], ["a", "c"], ["b"], ["scratch"]];
  for (const [i, current] of stops.entries()) {
    expect(adjacentProjectScope(projects, current, group, "back")).toEqual(stops[i - 1]);
    expect(adjacentProjectScope(projects, current, group, "forward")).toEqual(stops[i + 1]);
  }
  expect(adjacentProjectScope(projects, ["a"], group, "back")).toEqual([]);
  expect(adjacentProjectScope(projects, ["a"], group, "forward")).toEqual(["b"]);
  const pinned = projectPickerOrder([{ ...scratch, pinned: true }, ...regular]);
  expect(adjacentProjectScope(pinned, [], [], "forward")).toEqual(["scratch"]);
});
