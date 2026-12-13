import type { DisplayPage, DisplayPrimitive } from "@betteroffice/docx/layout/render";
import { describe, expect, it } from "vite-plus/test";
import { maxImageSide } from "./vector-pictures";
import { pictureSizes } from "./word-document";

function makePage(primitives: DisplayPrimitive[]): DisplayPage {
  return { pageIndex: 0, width: 720, height: 700, primitives };
}

describe("pictureSizes", () => {
  it("sizes stretched shape picture fills using stretch and crop rects", () => {
    const sizes = pictureSizes(
      makePage([
        {
          kind: "shape",
          x: 0,
          y: 0,
          w: 480,
          h: 240,
          geometryPath: [],
          fillPaint: {
            kind: "picture",
            pictureSrc: "media:0",
            pictureFillMode: "stretch",
            pictureStretchRect: { left: 0.25, right: 0.25 },
            pictureSrcRect: { left: 0.25, right: 0.25, top: 0.25, bottom: 0.25 },
          },
        },
        {
          kind: "shape",
          x: 0,
          y: 0,
          w: 300,
          h: 150,
          geometryPath: [],
          fillPaint: {
            kind: "picture",
            pictureRelId: "media:1",
          },
        },
      ]),
      2,
    );

    expect(sizes.get("media:0")).toEqual({ width: 960, height: 960 });
    expect(sizes.get("media:1")).toEqual({ width: 600, height: 300 });
  });

  it("scales cropped image primitives by their visible fraction and skips over-cropped images", () => {
    const sizes = pictureSizes(
      makePage([
        {
          kind: "image",
          relId: "media:0",
          x: 0,
          y: 0,
          w: 480,
          h: 240,
          crop: { left: 0.45, right: 0.45, top: 0.45, bottom: 0.45 },
        },
        {
          kind: "image",
          relId: "media:1",
          x: 0,
          y: 0,
          w: 400,
          h: 200,
          crop: { left: -0.5, right: -0.5, top: 0, bottom: 0 },
        },
        {
          kind: "image",
          relId: "media:2",
          x: 0,
          y: 0,
          w: 200,
          h: 100,
          crop: { left: 0.6, right: 0.5, top: 0, bottom: 0 },
        },
      ]),
      1,
    );

    expect(sizes.get("media:0")).toEqual({ width: maxImageSide, height: maxImageSide / 2 });
    expect(sizes.get("media:1")).toEqual({ width: 200, height: 200 });
    expect(sizes.has("media:2")).toBe(false);
  });

  it("keeps tiled shape fills at intrinsic size regardless of primitive order", () => {
    const tiledShape = (source: string): DisplayPrimitive => ({
      kind: "shape",
      x: 0,
      y: 0,
      w: 400,
      h: 200,
      geometryPath: [],
      fillPaint: {
        kind: "picture",
        pictureSrc: source,
        pictureFillMode: "tile",
      },
    });
    const image = (relId: string): DisplayPrimitive => ({
      kind: "image",
      relId,
      x: 0,
      y: 0,
      w: 400,
      h: 200,
    });

    const sizes = pictureSizes(
      makePage([image("media:0"), tiledShape("media:0"), tiledShape("media:1"), image("media:1")]),
      1,
    );

    expect(sizes.has("media:0")).toBe(true);
    expect(sizes.get("media:0")).toBeUndefined();
    expect(sizes.has("media:1")).toBe(true);
    expect(sizes.get("media:1")).toBeUndefined();
  });
});
