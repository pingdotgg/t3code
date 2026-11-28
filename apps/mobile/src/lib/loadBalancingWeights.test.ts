import { describe, expect, it } from "vite-plus/test";

import { loadBalancingWeight, sanitizeLoadBalancingWeights } from "./loadBalancingWeights";

describe("load balancing weights", () => {
  it("keeps whole weights from 0 to 100 and drops the rest", () => {
    expect(
      sanitizeLoadBalancingWeights({
        pc: 100,
        laptop: 0,
        server: 25,
        "": 50,
        fraction: 12.5,
        negative: -1,
        large: 101,
        text: "50",
      }),
    ).toEqual({ pc: 100, laptop: 0, server: 25 });
    expect(sanitizeLoadBalancingWeights([50])).toBeUndefined();
    expect(sanitizeLoadBalancingWeights(null)).toBeUndefined();
  });

  it("treats a machine without a weight as normal", () => {
    expect(loadBalancingWeight({ pc: 0 }, "pc")).toBe(0);
    expect(loadBalancingWeight({}, "pc")).toBe(50);
  });
});
