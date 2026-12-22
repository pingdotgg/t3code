import type { DisplayPage, DisplayPrimitive } from "@betteroffice/docx/layout/render";
import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { prepareOffice } from "../officeArchive";
import {
  openWordDocument,
  pictureSizes,
  scaleTiledPictures,
  withIntrinsicTiles,
} from "./word-document";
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

describe("openWordDocument", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("clears highlights on resolved comment threads with replies while keeping open threads active", async () => {
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return null;
        }
      },
    );

    const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
    const w14 = "http://schemas.microsoft.com/office/word/2010/wordml";
    const w15 = "http://schemas.microsoft.com/office/word/2012/wordml";
    const r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const paragraph = (text: string, ids: number[]) =>
      `<w:p>${ids.map((id) => `<w:commentRangeStart w:id="${id}"/>`).join("")}<w:r><w:t>${text}</w:t></w:r>${ids
        .toReversed()
        .map((id) => `<w:commentRangeEnd w:id="${id}"/>`)
        .join(
          "",
        )}${ids.map((id) => `<w:r><w:commentReference w:id="${id}"/></w:r>`).join("")}</w:p>`;
    const comment = (id: number) =>
      `<w:comment w:id="${id}" w:author="A"><w:p w14:paraId="${id.toString(16).padStart(8, "0")}"><w:r><w:t>c${id}</w:t></w:r></w:p></w:comment>`;
    const meta = (id: number, done: boolean, parent?: number) =>
      `<w15:commentEx w15:paraId="${id.toString(16).padStart(8, "0")}"${parent === undefined ? "" : ` w15:paraIdParent="${parent.toString(16).padStart(8, "0")}"`} w15:done="${done ? 1 : 0}"/>`;

    const zip = new JSZip();
    zip.file(
      "[Content_Types].xml",
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/><Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml"/></Types>`,
    );
    zip.file(
      "_rels/.rels",
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${r}/officeDocument" Target="word/document.xml"/></Relationships>`,
    );
    zip.file(
      "word/_rels/document.xml.rels",
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="${r}/comments" Target="comments.xml"/><Relationship Id="rId3" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/></Relationships>`,
    );
    zip.file(
      "word/document.xml",
      `<w:document xmlns:w="${w}"><w:body>${paragraph("OpenReply", [0, 1])}${paragraph("OpenDoneReply", [2, 3])}${paragraph("ResolvedReply", [4, 5])}${paragraph("ResolvedDoneReply", [6, 7])}${paragraph("ResolvedNested", [8, 9, 10])}${paragraph("ResolvedStandalone", [11])}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`,
    );
    zip.file(
      "word/comments.xml",
      `<w:comments xmlns:w="${w}" xmlns:w14="${w14}">${Array.from({ length: 12 }, (_, id) => comment(id)).join("")}</w:comments>`,
    );
    zip.file(
      "word/commentsExtended.xml",
      `<w15:commentsEx xmlns:w15="${w15}">${meta(0, false)}${meta(1, false, 0)}${meta(2, false)}${meta(3, true, 2)}${meta(4, true)}${meta(5, false, 4)}${meta(6, true)}${meta(7, true, 6)}${meta(8, true)}${meta(9, false, 8)}${meta(10, false, 9)}${meta(11, true)}</w15:commentsEx>`,
    );

    const prepared = await prepareOffice(await zip.generateAsync({ type: "arraybuffer" }), "docx");
    const doc = await openWordDocument(new Uint8Array(prepared.bytes), undefined);
    const primitives = doc.pages()[0]!.primitives;
    const statuses = primitives.flatMap((primitive) =>
      primitive.kind === "glyphRun" && primitive.commentIds?.length && primitive.comment?.status
        ? [[primitive.commentIds.join(","), primitive.comment.status]]
        : [],
    );
    const highlighted = primitives.flatMap((primitive) =>
      primitive.kind === "decoration" && primitive.commentIds?.length
        ? [primitive.commentIds.join(",")]
        : [],
    );

    expect(Object.fromEntries(statuses)).toEqual({
      "0,1": "active",
      "2,3": "active",
      "4,5": "resolved",
      "6,7": "resolved",
      "8,9,10": "resolved",
      "11": "resolved",
    });
    expect([...new Set(highlighted)]).toEqual(["0,1", "2,3"]);
  });
});
