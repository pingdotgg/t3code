import { describe, expect, it } from "vite-plus/test";

import { formatModelDimensions, formatModelTriangles } from "./format.ts";

const MILLIMETRES_PER_UNIT = { glb: 1000, stl: 1, obj: null } as const;

const summary = (
  format: "glb" | "stl" | "obj" | "3mf",
  size: [number, number, number],
  millimetresPerUnit: number | null = format === "3mf" ? 1 : MILLIMETRES_PER_UNIT[format],
) => ({ format, meshes: 1, triangles: 1, size, millimetresPerUnit });

describe("model stats", () => {
  it.each([
    [summary("glb", [0.124, 0.08, 0.092]), "124 × 80 × 92 mm"],
    [summary("glb", [12, 3.5, 2]), "12 × 3.5 × 2 m"],
    [summary("stl", [124.04, 8.256, 92]), "124 × 8.26 × 92 mm"],
    [summary("obj", [1, 2, 3]), "1 × 2 × 3"],
    [summary("3mf", [2, 1, 0.5], 25.4), "50.8 × 25.4 × 12.7 mm"],
    [summary("3mf", [1500, 2, 3], 10), "15 × 0.02 × 0.03 m"],
  ])("formats %o as %s", (input, expected) => {
    expect(formatModelDimensions(input, "en-US")).toBe(expected);
  });

  it("abbreviates triangle counts", () => {
    expect(formatModelTriangles(12_800, "en-US")).toBe("12.8k");
    expect(formatModelTriangles(640, "en-US")).toBe("640");
  });
});
