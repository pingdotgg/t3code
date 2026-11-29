import { describe, expect, it } from "vite-plus/test";

import {
  arb,
  assertFormalInvariants,
  assertMutantViolatesInvariant,
  forAll,
  forAllAsync,
  PropertyCheckError,
  type StateSpaceSpec,
} from "./propertyCheck.ts";

describe("propertyCheck toolkit", () => {
  it("runs deterministic seeded properties and shrinks counterexamples", () => {
    let caught: unknown;
    try {
      forAll(
        arb.integer(0, 100),
        (n) => {
          expect(n).toBeLessThan(10);
        },
        { runs: 200, seed: 42 },
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(PropertyCheckError);
    expect((caught as PropertyCheckError).shrunkInput).toBe(10);
  });

  it("supports async property checks", async () => {
    await forAllAsync(
      arb.integer(1, 20),
      async (n) => {
        expect(await Promise.resolve(n)).toBeGreaterThan(0);
      },
      { runs: 25, seed: 43 },
    );
  });

  it("generates acyclic parent graphs when allowCycles is false", () => {
    forAll(
      arb.parentGraph(8, { allowCycles: false }),
      (parents) => {
        for (let node = 0; node < parents.length; node += 1) {
          const seen = new Set<number>();
          let cursor: number | null = node;
          while (cursor !== null) {
            expect(seen.has(cursor)).toBe(false);
            seen.add(cursor);
            cursor = parents[cursor] ?? null;
          }
        }
      },
      { runs: 100, seed: 99 },
    );
  });

  it("explores bounded BFS state spaces and catches fault mutants", () => {
    interface CounterState {
      readonly count: number;
      readonly capacity: number;
    }
    interface CounterFaults {
      readonly allowOverflow?: boolean;
    }

    const spec: StateSpaceSpec<CounterState, CounterFaults> = {
      initial: { count: 0, capacity: 2 },
      serialize: (s) => `${s.count}/${s.capacity}`,
      checkInvariants: (s) =>
        s.count < 0 ? "non-negative" : s.count > s.capacity ? "capacity-bound" : undefined,
      transitions: (s, faults) => {
        const edges = [];
        if (s.count < s.capacity || faults.allowOverflow) {
          edges.push({ label: "inc", next: { ...s, count: s.count + 1 } });
        }
        if (s.count > 0) {
          edges.push({ label: "dec", next: { ...s, count: s.count - 1 } });
        }
        return edges;
      },
    };

    const clean = assertFormalInvariants(spec);
    expect(clean.exploredStates).toBe(3);

    const counterexample = assertMutantViolatesInvariant(
      spec,
      { allowOverflow: true },
      "capacity-bound",
    );
    expect(counterexample.trace).toEqual(["inc", "inc", "inc"]);
  });
});
