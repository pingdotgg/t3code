import { describe, expect, it } from "vite-plus/test";

import { projectFilterOrder } from "@t3tools/client-runtime/state/project-grouping";
import { adjacentProjectScope } from "./sidebar/projectSwipe";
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
  const regular = ["a", "b", "c"].map((projectKey) => ({
    projectKey,
    pinned: false,
    isScratch: false,
  }));
  const projects = projectFilterOrder([scratch, ...regular], (p) => p.isScratch);
  const group = ["c", "a"];
  const stops = [[], ["a", "c"], ["b"], ["scratch"]];
  for (const [i, current] of stops.entries()) {
    expect(adjacentProjectScope(projects, current, group, "back")).toEqual(stops[i - 1]);
    expect(adjacentProjectScope(projects, current, group, "forward")).toEqual(stops[i + 1]);
  }
  expect(adjacentProjectScope(projects, ["a"], group, "back")).toEqual([]);
  expect(adjacentProjectScope(projects, ["a"], group, "forward")).toEqual(["b"]);
  const pinned = projectFilterOrder([{ ...scratch, pinned: true }, ...regular], (p) => p.isScratch);
  expect(adjacentProjectScope(pinned, [], [], "forward")).toEqual(["scratch"]);
});
