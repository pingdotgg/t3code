import { describe, expect, it } from "vite-plus/test";

import { getLiveEstimates, observeLiveTurns } from "./threadCostStore";

const snapshot = (inputTokens: number, outputTokens: number, second: number) => ({
  id: "turn-1",
  model: "model-a",
  usage: {
    inputTokens,
    cachedInputTokens: 0,
    outputTokens,
    updatedAt: `2026-12-10T10:00:${String(second).padStart(2, "0")}Z`,
  },
});

describe("live turn estimates", () => {
  it("sums a turn's model requests and forgets the turn once it is no longer live", () => {
    observeLiveTurns("thread-a", [snapshot(100, 10, 1)]);
    observeLiveTurns("thread-a", [snapshot(100, 30, 2)]);
    // A new input size is the next model request; the previous one is kept in the sum.
    observeLiveTurns("thread-a", [snapshot(250, 5, 3)]);
    observeLiveTurns("thread-b", [{ ...snapshot(40, 4, 1), id: "turn-2" }]);
    expect(getLiveEstimates().get("turn-1")).toEqual({
      inputTokens: 350,
      cachedInputTokens: 0,
      outputTokens: 35,
    });

    observeLiveTurns("thread-a", []);
    expect([...getLiveEstimates().keys()]).toEqual(["turn-2"]);
    observeLiveTurns("thread-b", []);
    expect(getLiveEstimates().size).toBe(0);
  });
});
