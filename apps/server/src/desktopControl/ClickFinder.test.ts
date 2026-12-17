import { describe, expect, it } from "@effect/vitest";

import { parsePoint } from "./ClickFinder.ts";

describe("parsePoint", () => {
  it("reads Holo's point from clean, loose and broken answers", () => {
    expect(parsePoint('{"x": 197, "y": 48}')).toEqual({ x: 197, y: 48 });
    expect(parsePoint("```json\n{ x: 12, y: 999 }\n```")).toEqual({ x: 12, y: 999 });
    expect(parsePoint('{"x":197, 48}')).toEqual({ x: 197, y: 48 });
    expect(parsePoint("nothing here")).toBeUndefined();
    expect(parsePoint('{"x": 1200, "y": 5}')).toBeUndefined();
  });
});
