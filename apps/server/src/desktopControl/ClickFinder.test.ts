import { describe, expect, it } from "@effect/vitest";

import { parsePoint, tileAround, tileToGlobal } from "./ClickFinder.ts";

describe("parsePoint", () => {
  it("reads Holo's point from clean, loose and broken answers", () => {
    expect(parsePoint('{"x": 197, "y": 48}')).toEqual({ x: 197, y: 48 });
    expect(parsePoint("```json\n{ x: 12, y: 999 }\n```")).toEqual({ x: 12, y: 999 });
    expect(parsePoint('{"x":197, 48}')).toEqual({ x: 197, y: 48 });
    expect(parsePoint("nothing here")).toBeUndefined();
    expect(parsePoint('{"x": 1200, "y": 5}')).toBeUndefined();
  });
});

describe("tiles", () => {
  // A 5120x1440 display, as the helper cuts it.
  const left = { id: "left", rect: { x: 0, y: 0, w: 2680, h: 1440 } };
  const right = { id: "right", rect: { x: 2440, y: 0, w: 2680, h: 1440 } };

  it("maps a tile's 0-1000 answer to global display points", () => {
    expect(tileToGlobal({ x: 1728, y: -200 }, right.rect, { x: 500, y: 500 })).toEqual({
      x: 5508,
      y: 520,
    });
  });

  it("looks closer on the tile that holds the point best", () => {
    const tiles = [left, right];
    expect(tileAround(tiles, { x: 2540, y: 700 })?.id).toBe("left");
    expect(tileAround(tiles, { x: 2580, y: 700 })?.id).toBe("right");
    expect(tileAround(tiles, { x: 6000, y: 700 })).toBeUndefined();
  });
});
