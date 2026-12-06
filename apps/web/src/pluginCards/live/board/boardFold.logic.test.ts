import { describe, expect, it } from "vite-plus/test";

import { boardFoldScrollTarget, boardFoldSides } from "./boardFold.logic";

describe("boardFoldSides", () => {
  it("keeps lanes in board order and counts exactly 90 percent as visible", () => {
    expect(
      boardFoldSides(
        [
          { lane: "parked", ratio: 0, center: -245 },
          { lane: "later", ratio: 0.899, center: -45 },
          { lane: "next", ratio: 0.9, center: 155 },
          { lane: "now", ratio: 1, center: 355 },
          { lane: "done", ratio: 0.899, center: 555 },
        ],
        250,
      ),
    ).toEqual({ left: ["parked", "later"], right: ["done"] });
  });

  it("splits partially visible lanes on their physical sides even between whole lanes", () => {
    expect(
      boardFoldSides(
        [
          { lane: "parked", ratio: 0.45, center: -5 },
          { lane: "later", ratio: 0.45, center: 105 },
          { lane: "next", ratio: 0, center: 215 },
          { lane: "now", ratio: 0, center: 325 },
          { lane: "done", ratio: 0, center: 435 },
        ],
        50,
      ),
    ).toEqual({ left: ["parked"], right: ["later", "next", "now", "done"] });
  });

  it("has no folded lanes before measurement or if all measured lanes are in view", () => {
    expect(boardFoldSides([], 250)).toEqual({ left: [], right: [] });
    expect(
      boardFoldSides(
        [
          { lane: "parked", ratio: 1, center: 50 },
          { lane: "later", ratio: 1, center: 150 },
          { lane: "next", ratio: 1, center: 250 },
          { lane: "now", ratio: 1, center: 350 },
          { lane: "done", ratio: 1, center: 450 },
        ],
        250,
      ),
    ).toEqual({ left: [], right: [] });
  });
});

describe("boardFoldScrollTarget", () => {
  const bounds = [
    { lane: "parked", left: 0, right: 90 },
    { lane: "later", left: 100, right: 190 },
    { lane: "next", left: 200, right: 290 },
    { lane: "now", left: 300, right: 390 },
    { lane: "done", left: 400, right: 490 },
  ] as const;

  it("balances both gutters around the three whole lanes starting at Later", () => {
    expect(boardFoldScrollTarget(bounds, "later", "left", 300, 190)).toBe(95);
  });

  it("balances both gutters around the three whole lanes ending at Now", () => {
    expect(boardFoldScrollTarget(bounds, "now", "right", 300, 190)).toBe(95);
  });

  it("fits a lane at exact width and excludes it one pixel below that width", () => {
    expect(boardFoldScrollTarget(bounds, "later", "left", 190, 300)).toBe(100);
    expect(boardFoldScrollTarget(bounds, "later", "left", 189, 301)).toBe(50.5);
  });

  it("clamps the first and last windows to the scroll bounds", () => {
    expect(boardFoldScrollTarget(bounds, "parked", "left", 300, 190)).toBe(0);
    expect(boardFoldScrollTarget(bounds, "done", "right", 300, 190)).toBe(190);
    expect(boardFoldScrollTarget(bounds, "later", "left", 500, 0)).toBe(0);
  });

  it("returns no scroll target for a missing lane, a zero-width lane, or a zero-width viewport", () => {
    expect(boardFoldScrollTarget(bounds.slice(1), "parked", "left", 300, 190)).toBeNull();
    expect(
      boardFoldScrollTarget([{ lane: "later", left: 100, right: 100 }], "later", "left", 300, 190),
    ).toBeNull();
    expect(boardFoldScrollTarget(bounds, "later", "left", 0, 490)).toBeNull();
  });
});
