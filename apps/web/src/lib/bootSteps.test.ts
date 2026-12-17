import { describe, expect, it } from "vite-plus/test";

import { bootStepToLit } from "./bootSteps";

describe("bootStepToLit", () => {
  it("lights one square per step, and all eight once the locale is ready with no migration", () => {
    expect([1, 2, 3, 4, 5, 6].map((step) => bootStepToLit(step, null))).toEqual([1, 2, 3, 4, 8, 8]);
  });

  it("lights squares 6 to 8 with migration progress", () => {
    expect(bootStepToLit(5, { current: 1, total: 4 })).toBe(6);
    expect(bootStepToLit(5, { current: 2, total: 4 })).toBe(7);
    expect(bootStepToLit(5, { current: 4, total: 4 })).toBe(8);
  });

  it("waits for the locale step before showing migration progress", () => {
    expect(bootStepToLit(2, { current: 1, total: 4 })).toBe(2);
  });

  it("ignores a migration with no steps", () => {
    expect(bootStepToLit(5, { current: 0, total: 0 })).toBe(8);
  });
});
