import { describe, expect, it } from "vite-plus/test";

import { adjacentMatchingKey, nextSavedViewId, rovingTargetIndex } from "./sidebarKeyboard.logic";

describe("rovingTargetIndex", () => {
  it("moves down and up, wrapping at the ends", () => {
    expect(rovingTargetIndex("ArrowDown", 0, 3)).toBe(1);
    expect(rovingTargetIndex("ArrowDown", 2, 3)).toBe(0);
    expect(rovingTargetIndex("ArrowUp", 1, 3)).toBe(0);
    expect(rovingTargetIndex("ArrowUp", 0, 3)).toBe(2);
  });

  it("jumps to the first and last item with Home and End", () => {
    expect(rovingTargetIndex("Home", 2, 4)).toBe(0);
    expect(rovingTargetIndex("End", 0, 4)).toBe(3);
  });

  it("enters from outside the items at either edge", () => {
    expect(rovingTargetIndex("ArrowDown", -1, 3)).toBe(0);
    expect(rovingTargetIndex("ArrowUp", -1, 3)).toBe(2);
  });

  it("uses Left and Right only when horizontal", () => {
    expect(rovingTargetIndex("ArrowRight", 0, 3)).toBeNull();
    expect(rovingTargetIndex("ArrowRight", 0, 3, "horizontal")).toBe(1);
    expect(rovingTargetIndex("ArrowLeft", 0, 3, "horizontal")).toBe(2);
    expect(rovingTargetIndex("ArrowDown", 0, 3, "horizontal")).toBeNull();
  });

  it("ignores other keys and empty lists", () => {
    expect(rovingTargetIndex("Enter", 0, 3)).toBeNull();
    expect(rovingTargetIndex("ArrowDown", -1, 0)).toBeNull();
  });
});

describe("adjacentMatchingKey", () => {
  const keys = ["a", "b", "c", "d", "e"];
  const needsYou = new Set(["b", "d"]);
  const matches = (key: string) => needsYou.has(key);

  it("finds the next and previous match from the current row, wrapping", () => {
    expect(adjacentMatchingKey({ keys, currentKey: "b", direction: "next", matches })).toBe("d");
    expect(adjacentMatchingKey({ keys, currentKey: "d", direction: "next", matches })).toBe("b");
    expect(adjacentMatchingKey({ keys, currentKey: "b", direction: "previous", matches })).toBe(
      "d",
    );
  });

  it("starts beside a current row that does not match", () => {
    expect(adjacentMatchingKey({ keys, currentKey: "c", direction: "next", matches })).toBe("d");
    expect(adjacentMatchingKey({ keys, currentKey: "c", direction: "previous", matches })).toBe(
      "b",
    );
  });

  it("starts from the list's edge without a listed current row", () => {
    expect(adjacentMatchingKey({ keys, currentKey: null, direction: "next", matches })).toBe("b");
    expect(adjacentMatchingKey({ keys, currentKey: "x", direction: "previous", matches })).toBe(
      "d",
    );
  });

  it("returns null when the current row is the only match, or nothing matches", () => {
    const only = (key: string) => key === "c";
    expect(adjacentMatchingKey({ keys, currentKey: "c", direction: "next", matches: only })).toBe(
      null,
    );
    expect(adjacentMatchingKey({ keys: [], currentKey: null, direction: "next", matches })).toBe(
      null,
    );
  });
});

describe("nextSavedViewId", () => {
  const views = [{ id: "one" }, { id: "two" }, { id: "three" }];

  it("applies the first view when none is applied", () => {
    expect(nextSavedViewId(views, null)).toBe("one");
    expect(nextSavedViewId(views, "gone")).toBe("one");
  });

  it("moves to the next view and wraps after the last", () => {
    expect(nextSavedViewId(views, "one")).toBe("two");
    expect(nextSavedViewId(views, "three")).toBe("one");
  });

  it("has nothing to apply without views", () => {
    expect(nextSavedViewId([], null)).toBeNull();
  });
});
