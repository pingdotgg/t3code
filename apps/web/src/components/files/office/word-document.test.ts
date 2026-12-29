import type { DisplayPage, DisplayPrimitive } from "@betteroffice/docx/layout/render";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { pictureSizes, scaleTiledPictures, withIntrinsicTiles } from "./word-document";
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

  it("scales capped tiled SVG fills back to intrinsic dimensions without mutating the page", async () => {
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return null;
        }
      },
    );
    vi.stubGlobal("ImageBitmap", function FakeImageBitmap() {});

    const svgBytes = new TextEncoder().encode('<svg width="4000" height="2000"/>');
    const resolver = createBitmapImageResolver((token) =>
      token === "media:0" ? { bytes: svgBytes, mimeType: "image/svg+xml" } : null,
    );
    const page = withIntrinsicTiles({
      ...makePage([
        {
          kind: "shape",
          x: 0,
          y: 0,
          w: 400,
          h: 200,
          geometryPath: [],
          fillPaint: {
            kind: "picture",
            pictureSrc: "media:0",
            pictureFillMode: "tile",
            pictureTile: { scaleX: 0.25, scaleY: 0.25, offsetX: 12 },
          },
        },
      ]),
      header: {
        rId: "rIdHeader",
        kind: "header",
        y: 0,
        height: 60,
        primitives: [
          {
            kind: "shape",
            x: 0,
            y: 0,
            w: 200,
            h: 40,
            geometryPath: [],
            fillPaint: { kind: "picture", pictureRelId: "media:0", pictureFillMode: "tile" },
          },
        ],
      },
    });
    const bodyTile = page.primitives[0];
    const tileSource = bodyTile?.kind === "shape" ? bodyTile.fillPaint?.pictureSrc : undefined;

    await resolver.resolve(tileSource!);
    const [request] = resolver.vectors(new Map());
    const capped = { width: 2560, height: 1280, close: vi.fn() } as unknown as ImageBitmap;
    resolver.provide([
      { asset: request!.asset, bitmap: capped, size: { width: 4000, height: 2000 } },
    ]);

    const scaled = scaleTiledPictures(page, resolver.tileScale);
    const scaledBody = scaled.primitives[0];
    const scaledHeader = scaled.header?.primitives[0];

    expect(scaledBody?.kind === "shape" ? scaledBody.fillPaint?.pictureTile : undefined).toEqual({
      scaleX: 0.25 * (4000 / 2560),
      scaleY: 0.25 * (2000 / 1280),
      offsetX: 12,
    });
    expect(
      scaledHeader?.kind === "shape" ? scaledHeader.fillPaint?.pictureTile : undefined,
    ).toEqual({
      scaleX: 4000 / 2560,
      scaleY: 2000 / 1280,
    });
    expect(bodyTile?.kind === "shape" ? bodyTile.fillPaint?.pictureTile?.scaleX : undefined).toBe(
      0.25,
    );
  });
});
