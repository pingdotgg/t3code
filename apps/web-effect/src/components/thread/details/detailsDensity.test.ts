import { describe, expect, it } from "vite-plus/test";

import { resolveThreadDetailsDensity } from "./detailsDensity.ts";

describe("resolveThreadDetailsDensity", () => {
  it("steps down only as far as the measured content needs", () => {
    // Unmeasured densities fit, so the card first renders full and measures it.
    expect(resolveThreadDetailsDensity(200, { full: 0, compact: 0 })).toBe("full");
    expect(resolveThreadDetailsDensity(400, { full: 360, compact: 0 })).toBe("full");
    expect(resolveThreadDetailsDensity(300, { full: 360, compact: 0 })).toBe("compact");
    expect(resolveThreadDetailsDensity(300, { full: 360, compact: 240 })).toBe("compact");
    expect(resolveThreadDetailsDensity(200, { full: 360, compact: 240 })).toBe("essential");
  });
});
