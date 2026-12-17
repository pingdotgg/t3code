import { describe, expect, it } from "vite-plus/test";

import { deriveSonderMarkState, sonderSquares } from "./sonderMark.logic";

const base = { planSteps: null, working: false, needsUser: false, contextPercent: null };
const steps = (done: number, total: number) =>
  Array.from({ length: total }, (_, i) => ({
    status: i < done ? ("completed" as const) : ("pending" as const),
  }));

describe("deriveSonderMarkState", () => {
  it("is dim and empty with no plan, idle, nothing pending", () => {
    expect(deriveSonderMarkState(base)).toEqual({
      lit: 0,
      pulse: false,
      diamond: "off",
      diamondFill: 0,
    });
  });

  it("pulses while working with no plan", () => {
    expect(deriveSonderMarkState({ ...base, working: true })).toMatchObject({
      lit: 0,
      pulse: true,
    });
  });

  it("lights squares by plan progress", () => {
    expect(deriveSonderMarkState({ ...base, planSteps: steps(3, 4) }).lit).toBe(6);
    expect(deriveSonderMarkState({ ...base, planSteps: [] }).lit).toBe(0);
  });

  it("derives the diamond from needsUser and context", () => {
    expect(deriveSonderMarkState({ ...base, needsUser: true }).diamond).toBe("on");
    expect(deriveSonderMarkState({ ...base, contextPercent: 85 }).diamond).toBe("warn");
    expect(deriveSonderMarkState({ ...base, contextPercent: 85, needsUser: true }).diamond).toBe(
      "on",
    );
    expect(deriveSonderMarkState({ ...base, contextPercent: 50 }).diamondFill).toBe(0.5);
    expect(deriveSonderMarkState({ ...base, contextPercent: null }).diamondFill).toBe(0);
  });
});

describe("sonderSquares", () => {
  it("returns 8 squares in row-major order for each cut", () => {
    expect(sonderSquares("master")).toHaveLength(8);
    expect(sonderSquares("master")[1]).toEqual({ x: 42.5, y: 10, size: 15 });
    expect(sonderSquares("small")[7]).toEqual({ x: 76.207, y: 76.207, size: 13.793 });
  });
});
