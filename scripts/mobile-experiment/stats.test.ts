import { describe, expect, it } from "@effect/vitest";

import { judge, levelFor, pairedDifference, planLooks, random } from "./stats.ts";

/** Runs one early-stopping experiment on launches whose noise has the slow tail real ones have. */
function experiment(next: () => number, shift: number) {
  const launch = () => 2_000 + 100 * -Math.log(1 - next());
  const looks = planLooks(24);
  const differences: number[] = [];
  for (const look of looks) {
    while (differences.length < look) differences.push(launch() + shift - launch());
    const verdict = judge(pairedDifference(differences, levelFor(looks)), 20);
    if (verdict !== "not enough evidence") return verdict;
  }
  return "not enough evidence";
}
const share = (shift: number, verdict: string) => {
  const next = random(7);
  const verdicts = Array.from({ length: 400 }, () => experiment(next, shift));
  return verdicts.filter((each) => each === verdict).length / verdicts.length;
};

describe("early-stopping comparison", () => {
  it("rarely calls two equal arms different, although it looks several times", () => {
    expect(share(0, "faster") + share(0, "slower")).toBeLessThan(0.07);
  });

  it("finds a real gain", () => {
    expect(share(-150, "faster")).toBeGreaterThan(0.9);
  });

  it("admits when it cannot tell", () => {
    expect(share(-30, "not enough evidence")).toBeGreaterThan(0.5);
  });

  it("starts the interval at the signed-rank test's published critical value", () => {
    // 8 for 10 pairs at 5%, so 8 averages are left out at each end.
    const result = pairedDifference([-12, -7, -3, 1, -9, -15, -4, -20, 2, -11], 0.05);
    expect(result).toEqual({ difference: -7.5, low: -13, high: -3 });
  });

  it("gives no interval when there are too few pairs for the level", () => {
    expect(pairedDifference([-5, -6, -7], 0.05).low).toBe(-Infinity);
  });
});
