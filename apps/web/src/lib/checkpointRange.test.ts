import { describe, expect, it } from "vite-plus/test";

import { resolveCheckpointRange } from "./checkpointRange";

const turns = [1, 2, 3, 4].map((count) => ({ runId: `r${count}`, checkpointTurnCount: count }));

describe("resolveCheckpointRange", () => {
  it("defaults to the previous turn", () => {
    expect(resolveCheckpointRange(turns[3]!, turns, undefined)).toEqual({
      fromTurnCount: 3,
      toTurnCount: 4,
      fromTurn: null,
    });
  });

  it("starts before the chosen earlier turn", () => {
    const range = resolveCheckpointRange(turns[3]!, turns, "r2");
    expect([range.fromTurnCount, range.toTurnCount, range.fromTurn?.runId]).toEqual([1, 4, "r2"]);
  });

  it("ignores a from turn that is not earlier or no longer exists", () => {
    expect(resolveCheckpointRange(turns[1]!, turns, "r4").fromTurn).toBeNull();
    expect(resolveCheckpointRange(turns[1]!, turns, "r2").fromTurn).toBeNull();
    expect(resolveCheckpointRange(turns[1]!, turns, "gone").fromTurn).toBeNull();
  });
});
