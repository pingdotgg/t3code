/**
 * Unit tests of the load score: the weight preference, the hard skips and the choice between
 * machines, with hand-made samples instead of real hosts.
 */
import { assert, describe, it } from "@effect/vitest";

import {
  chooseByLoad,
  loadWeightFactor,
  NEUTRAL_LOAD_WEIGHT,
  scoreLoad,
  type LoadSample,
} from "./loadBalancing.ts";

const GB = 1024 ** 3;
const NOW = 1_000_000;

function sample(cpuCount: number, cpuUtilization: number, freeGb: number, totalGb = 16) {
  return {
    sampledAt: NOW,
    cpuUtilization,
    cpuCount,
    availableMemoryBytes: freeGb * GB,
    totalMemoryBytes: totalGb * GB,
  } satisfies LoadSample;
}

describe("loadWeightFactor", () => {
  it("keeps the neutral weight at 1 and makes Prefer count 8x", () => {
    assert.strictEqual(loadWeightFactor(NEUTRAL_LOAD_WEIGHT), 1);
    assert.strictEqual(loadWeightFactor(100), 8);
    assert.isBelow(loadWeightFactor(25), 0.4);
  });
});

describe("chooseByLoad", () => {
  it("picks a preferred machine over a bigger, idler one at normal weight", () => {
    // The case that prompted the curve: a 12-core host set to Prefer against a 16-core laptop.
    const chosen = chooseByLoad(
      [
        { environmentId: "pc", resources: sample(12, 0.4, 6), weight: 100 },
        { environmentId: "laptop", resources: sample(16, 0.1, 10), weight: NEUTRAL_LOAD_WEIGHT },
      ],
      NOW,
    );
    assert.strictEqual(chosen, "pc");
  });

  it("still leaves a preferred machine that is about to run out of RAM", () => {
    const chosen = chooseByLoad(
      [
        { environmentId: "pc", resources: sample(12, 0.1, 1.5), weight: 100 },
        { environmentId: "laptop", resources: sample(16, 0.5, 6), weight: NEUTRAL_LOAD_WEIGHT },
      ],
      NOW,
    );
    assert.strictEqual(chosen, "laptop");
  });
});

describe("scoreLoad", () => {
  it("skips a machine under 2 GB free even when the share looks fine", () => {
    const result = scoreLoad(
      { environmentId: "small", resources: sample(4, 0.1, 1.8, 8), weight: 100 },
      NOW,
    );
    assert.strictEqual(result.skip, "memory-full");
  });

  it("excludes weight 0", () => {
    const result = scoreLoad({ environmentId: "x", resources: sample(8, 0.1, 8), weight: 0 }, NOW);
    assert.strictEqual(result.skip, "excluded");
  });
});
