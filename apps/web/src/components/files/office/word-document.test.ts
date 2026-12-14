import type { DisplayPage, DisplayPrimitive } from "@betteroffice/docx/layout/render";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { pictureSizes, withIntrinsicTiles } from "./word-document";
import { createBitmapImageResolver } from "./word-images";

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
});

describe("createBitmapImageResolver", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps a tiled SVG at its own size beside the same SVG drawn sized on one page", async () => {
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return null;
        }
      },
    );
    vi.stubGlobal("ImageBitmap", function FakeImageBitmap() {});

    const svgBytes = new TextEncoder().encode('<svg width="24" height="24"/>');
    const resolver = createBitmapImageResolver((token) =>
      token === "media:0" ? { bytes: svgBytes, mimeType: "image/svg+xml" } : null,
    );
    const page = withIntrinsicTiles(
      makePage([
        { kind: "image", relId: "media:0", x: 0, y: 0, w: 240, h: 240 },
        {
          kind: "shape",
          x: 0,
          y: 0,
          w: 400,
          h: 200,
          geometryPath: [],
          fillPaint: { kind: "picture", pictureSrc: "media:0", pictureFillMode: "tile" },
        },
      ]),
    );
    const [image, tile] = page.primitives;
    const tileSource = tile?.kind === "shape" ? tile.fillPaint?.pictureSrc : undefined;
    const sizes = pictureSizes(page, 1);

    expect(sizes.get("media:0")).toEqual({ width: 240, height: 240 });
    expect(image?.kind === "image" && image.relId).toBe("media:0");
    expect(tileSource).toBeDefined();
    expect(tileSource).not.toBe("media:0");

    expect(await resolver.resolve("media:0")).toBeNull();
    expect(await resolver.resolve(tileSource!)).toBeNull();

    const requests = resolver.vectors(sizes);
    expect(requests.map((request) => request.size)).toEqual([
      { width: 240, height: 240 },
      undefined,
    ]);

    const sized = { width: 240, height: 240, close: vi.fn() } as unknown as ImageBitmap;
    const intrinsic = { width: 24, height: 24, close: vi.fn() } as unknown as ImageBitmap;
    resolver.provide([
      { asset: requests[0]!.asset, bitmap: sized },
      { asset: requests[1]!.asset, bitmap: intrinsic },
    ]);

    expect(await resolver.resolve("media:0")).toBe(sized);
    expect(await resolver.resolve(tileSource!)).toBe(intrinsic);
    expect(resolver.vectors(sizes)).toEqual([]);

    // A failed larger size keeps the smaller bitmap and leaves the picture eligible for a later size.
    const zoomed = new Map([["media:0", { width: 960, height: 960 }]]);
    await resolver.resolve("media:0");
    const [failing] = resolver.vectors(zoomed);
    expect(failing?.size).toEqual({ width: 960, height: 960 });
    resolver.provide([{ asset: failing!.asset, bitmap: undefined }]);

    expect(await resolver.resolve("media:0")).toBe(sized);
    const settled = new Map([["media:0", { width: 480, height: 480 }]]);
    expect(resolver.vectors(settled).map((request) => request.size)).toEqual([
      { width: 480, height: 480 },
    ]);
  });
});
