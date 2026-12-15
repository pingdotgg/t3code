import type { SlidePrimitive } from "@betteroffice/pptx";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { vectorRasterSize } from "./vector-pictures";

async function loadWorkerModule() {
  vi.stubGlobal("self", { addEventListener: vi.fn(), postMessage: vi.fn() });
  return import("./presentation.worker");
}

describe("presentation vector tile scaling", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("scales tiled vector pictures by intrinsic over bitmap dimensions, including nested table cells", async () => {
    const { tileScalePrimitive } = await loadWorkerModule();
    const blob = new Blob(["<svg/>"], { type: "image/svg+xml" });
    const pictures = new Map([
      [
        "large",
        {
          kind: "vector" as const,
          blob,
          bitmap: { width: 2560, height: 1280 } as ImageBitmap,
          size: { width: 4000, height: 2000 },
          failed: false,
        },
      ],
      [
        "small-stretched",
        {
          kind: "vector" as const,
          blob,
          bitmap: { width: 480, height: 480 } as ImageBitmap,
          size: { width: 20, height: 20 },
          failed: false,
        },
      ],
    ]);

    const large: SlidePrimitive = {
      kind: "image",
      objectId: 1,
      name: "LargeTiled",
      x: 0,
      y: 0,
      w: 960,
      h: 270,
      assetId: "large",
      tile: { scaleX: 0.25, scaleY: 0.25 },
    };
    const table: SlidePrimitive = {
      kind: "table",
      objectId: 2,
      name: "Table 1",
      label: "Table 1",
      x: 0,
      y: 0,
      w: 200,
      h: 100,
      primitives: [
        {
          kind: "image",
          objectId: 3,
          name: "CellTiled",
          x: 0,
          y: 0,
          w: 200,
          h: 100,
          assetId: "small-stretched",
          tile: { scaleX: 1, scaleY: 1 },
        },
      ],
    };

    const scaledLarge = await tileScalePrimitive(large, async (asset) => pictures.get(asset)!);
    const scaledTable = await tileScalePrimitive(table, async (asset) => pictures.get(asset)!);

    expect(scaledLarge.kind === "image" ? scaledLarge.tile : undefined).toEqual({
      scaleX: 0.25 * (4000 / 2560),
      scaleY: 0.25 * (2000 / 1280),
    });
    const cell = scaledTable.kind === "table" ? scaledTable.primitives[0] : undefined;
    expect(cell?.kind === "image" ? cell.tile : undefined).toEqual({
      scaleX: 20 / 480,
      scaleY: 20 / 480,
    });
  });

  it("preserves stretched sizes alongside tiled uses and upgrades cross-slide SVG tiles without ping-ponging", async () => {
    const { vectorRequestFor, vectorSizes } = await loadWorkerModule();
    const blob = new Blob(["<svg/>"], { type: "image/svg+xml" });

    const mixed: SlidePrimitive[] = [
      {
        kind: "image",
        objectId: 1,
        name: "Stretched",
        x: 0,
        y: 0,
        w: 480,
        h: 200,
        assetId: "shared",
      },
      {
        kind: "image",
        objectId: 2,
        name: "Tiled",
        x: 0,
        y: 220,
        w: 480,
        h: 200,
        assetId: "shared",
        tile: { scaleX: 1, scaleY: 1 },
      },
    ];
    const need = vectorSizes(mixed, 1).get("shared");
    expect(need).toEqual({ size: { width: 480, height: 200 }, tile: true });

    const first = vectorRequestFor("shared", blob, undefined, undefined, need);
    expect(first).toEqual({ asset: "shared", blob, size: { width: 480, height: 200 }, tile: true });
    expect(vectorRasterSize(first!, { width: 4000, height: 4000 })).toEqual({
      width: 2560,
      height: 2560,
    });
    expect(vectorRasterSize(first!, { width: 20, height: 20 })).toEqual({
      width: 480,
      height: 200,
    });
    expect(vectorRasterSize(first!, undefined)).toEqual({ width: 480, height: 200 });
    expect(vectorRasterSize({ size: undefined, tile: true }, undefined)).toBeUndefined();

    // Cross-slide: small stretched bitmap upgrades to capped intrinsic when tiled on another slide.
    const upgrade = vectorRequestFor(
      "shared",
      blob,
      { width: 40, height: 40 },
      { width: 4000, height: 4000 },
      { size: undefined, tile: true },
    );
    expect(upgrade?.size).toEqual({ width: 2560, height: 2560 });

    // Cross-slide: wide stretched bitmap expands only the missing axis so returning does not ping-pong.
    const merged = vectorRequestFor(
      "shared",
      blob,
      { width: 1200, height: 100 },
      { width: 400, height: 400 },
      { size: undefined, tile: true },
    );
    expect(merged?.size).toEqual({ width: 1200, height: 400 });

    // Cross-slide: an existing larger stretched bitmap already covers a small tiled SVG.
    expect(
      vectorRequestFor(
        "shared",
        blob,
        { width: 480, height: 480 },
        { width: 20, height: 20 },
        { size: undefined, tile: true },
      ),
    ).toBeUndefined();
  });
});
