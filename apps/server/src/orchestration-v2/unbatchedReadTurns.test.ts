import { describe, expect, it } from "@effect/vitest";

import { makeUnbatchedReadTurns } from "./unbatchedReadTurns.ts";

describe("makeUnbatchedReadTurns", () => {
  it("reads the longest unread first, so every due pull request gets its turn", () => {
    const turns = makeUnbatchedReadTurns();
    const due = ["a", "b", "c", "d", "e", "f", "g"];

    expect([...turns.select(due)]).toEqual(["a", "b", "c", "d", "e"]);
    expect([...turns.select(due)]).toEqual(["f", "g", "a", "b", "c"]);
    expect([...turns.select(due)]).toEqual(["d", "e", "f", "g", "a"]);
  });

  it("forgets a pull request that is no longer swept", () => {
    const turns = makeUnbatchedReadTurns();
    turns.select(["x", "a"]);
    turns.retain(new Set());

    expect([...turns.select(["a", "b", "c", "d", "e", "x"])]).toEqual(["a", "b", "c", "d", "e"]);
  });
});
