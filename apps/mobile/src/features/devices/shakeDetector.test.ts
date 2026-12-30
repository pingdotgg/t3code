import { expect, it } from "vite-plus/test";
import { createShakeDetector } from "./shakeDetector";

it("ignores consecutive high samples from a single bump", () => {
  const shaken = createShakeDetector();
  const bump = [1, 2.2, 2, 1].map((z, index) => shaken({ x: 0, y: 0, z, timestamp: index * 50 }));
  expect(bump).toEqual([false, false, false, false]);
});
