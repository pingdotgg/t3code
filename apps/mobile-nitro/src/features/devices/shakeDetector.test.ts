import { describe, expect, it } from "vite-plus/test";
import { createShakeDetector } from "./shakeDetector.ts";

describe("createShakeDetector", () => {
  it("fires on two jolts within the window and respects cooldown", () => {
    const shaken = createShakeDetector();
    expect(shaken({ x: 0, y: 1, z: 0, timestamp: 100 })).toBe(false);
    expect(shaken({ x: 2.0, y: 0, z: 0, timestamp: 200 })).toBe(false);
    expect(shaken({ x: 0, y: 2.1, z: 0, timestamp: 450 })).toBe(true);
    // Cooldown suppresses immediate subsequent jolts
    expect(shaken({ x: 2.5, y: 0, z: 0, timestamp: 700 })).toBe(false);
    expect(shaken({ x: 2.5, y: 0, z: 0, timestamp: 800 })).toBe(false);
    // After cooldown expires, two jolts fire again
    expect(shaken({ x: 2.0, y: 0, z: 0, timestamp: 1500 })).toBe(false);
    expect(shaken({ x: 2.0, y: 0, z: 0, timestamp: 1700 })).toBe(true);
  });

  it("drops stale jolts outside the time window", () => {
    const shaken = createShakeDetector({ window: 500 });
    expect(shaken({ x: 2.0, y: 0, z: 0, timestamp: 100 })).toBe(false);
    expect(shaken({ x: 2.0, y: 0, z: 0, timestamp: 700 })).toBe(false);
    expect(shaken({ x: 2.0, y: 0, z: 0, timestamp: 900 })).toBe(true);
  });
});
