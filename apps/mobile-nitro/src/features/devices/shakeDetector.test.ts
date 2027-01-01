import { describe, expect, it } from "vite-plus/test";
import { createShakeDetector } from "./shakeDetector.ts";

describe("createShakeDetector", () => {
  it("fires on two separated jolts within the window and respects cooldown", () => {
    const shaken = createShakeDetector();
    expect(shaken({ x: 0, y: 1, z: 0, timestamp: 100 })).toBe(false);
    expect(shaken({ x: 2.0, y: 0, z: 0, timestamp: 200 })).toBe(false);
    expect(shaken({ x: 0, y: 1, z: 0, timestamp: 320 })).toBe(false);
    expect(shaken({ x: 0, y: 2.1, z: 0, timestamp: 450 })).toBe(true);
    // Cooldown suppresses immediate subsequent jolts
    expect(shaken({ x: 0, y: 1, z: 0, timestamp: 600 })).toBe(false);
    expect(shaken({ x: 2.5, y: 0, z: 0, timestamp: 700 })).toBe(false);
    expect(shaken({ x: 0, y: 1, z: 0, timestamp: 750 })).toBe(false);
    expect(shaken({ x: 2.5, y: 0, z: 0, timestamp: 800 })).toBe(false);
    // After cooldown expires, two separated jolts fire again
    expect(shaken({ x: 0, y: 1, z: 0, timestamp: 1460 })).toBe(false);
    expect(shaken({ x: 2.0, y: 0, z: 0, timestamp: 1500 })).toBe(false);
    expect(shaken({ x: 0, y: 1, z: 0, timestamp: 1600 })).toBe(false);
    expect(shaken({ x: 2.0, y: 0, z: 0, timestamp: 1700 })).toBe(true);
  });

  it("ignores consecutive high samples and rapid bounces from a single bump", () => {
    const sustained = createShakeDetector();
    expect(sustained({ x: 2.0, y: 0, z: 0, timestamp: 100 })).toBe(false);
    expect(sustained({ x: 2.1, y: 0, z: 0, timestamp: 120 })).toBe(false);
    expect(sustained({ x: 2.0, y: 0, z: 0, timestamp: 250 })).toBe(false);

    const bounced = createShakeDetector();
    expect(bounced({ x: 2.0, y: 0, z: 0, timestamp: 100 })).toBe(false);
    expect(bounced({ x: 0, y: 1, z: 0, timestamp: 140 })).toBe(false);
    expect(bounced({ x: 1.9, y: 0, z: 0, timestamp: 160 })).toBe(false);
    expect(bounced({ x: 2.0, y: 0, z: 0, timestamp: 210 })).toBe(false);
    expect(bounced({ x: 0, y: 1, z: 0, timestamp: 220 })).toBe(false);
    expect(bounced({ x: 2.0, y: 0, z: 0, timestamp: 280 })).toBe(true);
  });

  it("drops stale jolts outside the time window", () => {
    const shaken = createShakeDetector({ window: 500 });
    expect(shaken({ x: 2.0, y: 0, z: 0, timestamp: 100 })).toBe(false);
    expect(shaken({ x: 0, y: 1, z: 0, timestamp: 200 })).toBe(false);
    expect(shaken({ x: 2.0, y: 0, z: 0, timestamp: 700 })).toBe(false);
    expect(shaken({ x: 0, y: 1, z: 0, timestamp: 800 })).toBe(false);
    expect(shaken({ x: 2.0, y: 0, z: 0, timestamp: 900 })).toBe(true);
  });
});
