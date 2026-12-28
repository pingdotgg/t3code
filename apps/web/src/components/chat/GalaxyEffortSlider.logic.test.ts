import { describe, expect, it } from "vite-plus/test";

import {
  GALAXY_EFFORT_LABELS,
  GALAXY_STAR_PATH,
  galaxyEffortLevel,
  galaxyEffortStops,
  namedGalaxyEffortLevel,
} from "./galaxyEffortLevels";

describe("galaxyEffortLevels", () => {
  it("exposes all 5 canonical tiers and a self-contained star path", () => {
    expect(GALAXY_EFFORT_LABELS).toHaveLength(5);
    expect(GALAXY_STAR_PATH.startsWith("M")).toBe(true);
    expect(GALAXY_STAR_PATH.endsWith("Z")).toBe(true);
  });

  it("maps canonical and alias reasoning ids across the 5-tier power curve", () => {
    expect(namedGalaxyEffortLevel("low")).toBe(0);
    expect(namedGalaxyEffortLevel("minimal")).toBe(0);
    expect(namedGalaxyEffortLevel("medium")).toBe(1);
    expect(namedGalaxyEffortLevel("high")).toBe(2);
    expect(namedGalaxyEffortLevel("xhigh")).toBe(3);
    expect(namedGalaxyEffortLevel("extra_high")).toBe(3);
    expect(namedGalaxyEffortLevel("max")).toBe(4);
    expect(namedGalaxyEffortLevel("extreme")).toBe(4);
    expect(namedGalaxyEffortLevel("ultrathink")).toBe(4);
    expect(namedGalaxyEffortLevel("custom-mode")).toBeUndefined();
  });

  it("maps 5-tier and 3-tier provider catalogs monotonically onto 0..4 stops", () => {
    expect(
      galaxyEffortStops([
        { id: "low" },
        { id: "medium" },
        { id: "high" },
        { id: "xhigh" },
        { id: "max" },
      ]),
    ).toEqual([0, 1, 2, 3, 4]);

    expect(galaxyEffortStops([{ id: "low" }, { id: "medium" }, { id: "high" }])).toEqual([0, 1, 2]);

    // Overlapping alias tiers fall back to even spread across 0..4.
    expect(galaxyEffortStops([{ id: "none" }, { id: "low" }, { id: "high" }])).toEqual([0, 2, 4]);

    expect(galaxyEffortLevel([{ id: "a" }, { id: "b" }, { id: "c" }], 1)).toBe(2);
  });
});
