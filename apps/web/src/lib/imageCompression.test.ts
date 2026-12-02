import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  compressImageForStash,
  compressImageToByteLimit,
  createComposerImageThumbnail,
  inheritComposerImageThumbnail,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
  MAX_STASH_IMAGE_DATA_URL_CHARS,
  prepareImageForAttachment,
  readComposerImageThumbnail,
} from "./imageCompression";

import { KIN_CHAT_PHOTO_MAX_EDGE } from "@t3tools/client-runtime/kin/kinPhotoFit";
import type { SnapShotSource } from "@t3tools/contracts";
import { hydrateImagesFromPersisted } from "../composerDraftStore";
import { readImageColorSpace } from "./imageCanvas";
import { resizeSnapShotSource } from "./snapShotSource";

const mocks = vi.hoisted(() => ({
  heicTo: vi.fn(),
}));

vi.mock("heic-to/csp", () => ({
  heicTo: mocks.heicTo,
}));

const originalCreateImageBitmap = globalThis.createImageBitmap;
const originalOffscreenCanvas = globalThis.OffscreenCanvas;

beforeEach(() => {
  vi.stubGlobal(
    "FileReader",
    class extends EventTarget {
      result: string | null = null;
      error: unknown = null;
      async readAsDataURL(blob: Blob) {
        try {
          const bytes = await blob.arrayBuffer();
          this.result = `data:${blob.type || "application/octet-stream"};base64,${Buffer.from(bytes).toString("base64")}`;
          this.dispatchEvent(new Event("load"));
        } catch (error) {
          this.error = error;
          this.dispatchEvent(new Event("error"));
        }
      }
    },
  );
});

function makeFile(sizeBytes: number, type = "image/png"): File {
  return new File([new Uint8Array(sizeBytes).fill(7)], "shot.png", { type });
}

function makeHeicFile(options?: {
  name?: string;
  type?: string;
  width?: number;
  height?: number;
  lastModified?: number;
  paddingBytes?: number;
}): File {
  const encoder = new TextEncoder();
  const makeBox = (name: string, ...contents: Uint8Array[]) => {
    const bytes = new Uint8Array(8 + contents.reduce((size, content) => size + content.length, 0));
    new DataView(bytes.buffer).setUint32(0, bytes.length);
    bytes.set(encoder.encode(name), 4);
    let offset = 8;
    for (const content of contents) {
      bytes.set(content, offset);
      offset += content.length;
    }
    return bytes;
  };

  const dimensions = new Uint8Array(12);
  const view = new DataView(dimensions.buffer);
  view.setUint32(4, options?.width ?? 4000);
  view.setUint32(8, options?.height ?? 3000);
  const properties = makeBox("iprp", makeBox("ipco", makeBox("ispe", dimensions)));

  return new File(
    [
      makeBox("ftyp", encoder.encode("heic"), new Uint8Array(4)),
      ...(options?.paddingBytes ? [makeBox("free", new Uint8Array(options.paddingBytes))] : []),
      makeBox("meta", new Uint8Array(4), properties),
    ],
    options?.name ?? "photo.heic",
    {
      type: options?.type ?? "image/heic",
      ...(options?.lastModified !== undefined ? { lastModified: options.lastModified } : {}),
    },
  );
}

function stubCanvasPipeline(
  sizeForQuality: (quality: number) => number,
  options?: { supportsWebp?: boolean; htmlCanvas?: boolean },
) {
  const supportsWebp = options?.supportsWebp ?? true;
  const close = vi.fn();
  const fillRect = vi.fn();
  const canvasSizes: Array<{ width: number; height: number }> = [];
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ width: 4000, height: 3000, close })),
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      constructor(
        public width: number,
        public height: number,
      ) {
        canvasSizes.push({ width, height });
      }
      getContext() {
        return {
          fillStyle: "",
          fillRect,
          drawImage: vi.fn(),
        };
      }
      async convertToBlob({ type, quality }: { type: string; quality: number }) {
        const resolvedType = type === "image/webp" && !supportsWebp ? "image/png" : type;
        return new Blob([new Uint8Array(sizeForQuality(quality))], { type: resolvedType });
      }
    },
  );
  if (options?.htmlCanvas) {
    const Canvas = globalThis.OffscreenCanvas;
    class HtmlCanvas extends Canvas {
      toBlob(callback: BlobCallback, type: string, quality: number) {
        void this.convertToBlob({ type, quality }).then(callback);
      }
    }
    vi.stubGlobal("OffscreenCanvas", undefined);
    vi.stubGlobal("HTMLCanvasElement", HtmlCanvas);
    vi.stubGlobal("document", { createElement: () => new HtmlCanvas(0, 0) });
  }
  return { close, fillRect, canvasSizes };
}

afterEach(() => {
  mocks.heicTo.mockReset();
  vi.unstubAllGlobals();
  globalThis.createImageBitmap = originalCreateImageBitmap;
  globalThis.OffscreenCanvas = originalOffscreenCanvas;
});

describe("compressImageForStash", () => {
  it("keeps the exact data URL budget boundary and original bytes", async () => {
    const original = makeFile(3);
    const dataUrl = "data:image/png;base64,BwcH";

    const result = await compressImageForStash(original, dataUrl.length);

    expect(result.ok && result.image.dataUrl).toBe(dataUrl);
    expect(result.ok && result.image.recompressed).toBe(false);
    expect(await compressImageForStash(original, dataUrl.length - 1)).toEqual({
      ok: false,
      reason: "too-large",
    });
  });

  it("compresses an oversized source before reading it as a data URL", async () => {
    stubCanvasPipeline(() => 120_000);
    const original = makeFile(4_000_000);
    const read = vi.spyOn(original, "arrayBuffer").mockRejectedValue(new Error("unneeded read"));

    const result = await compressImageForStash(original);

    expect(result.ok && result.image.recompressed).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  it("encodes on the main thread when the image worker fails during the canvas snapshot", async () => {
    stubCanvasPipeline(() => 120_000);
    const workers: EventTarget[] = [];
    const postMessage = vi.fn();
    vi.stubGlobal(
      "Worker",
      class extends EventTarget {
        postMessage = postMessage;
        terminate() {}
        constructor() {
          super();
          workers.push(this);
        }
      },
    );
    vi.mocked(createImageBitmap).mockImplementation(async (source) => {
      if (source instanceof OffscreenCanvas) workers[0]?.dispatchEvent(new Event("error"));
      return { width: 4000, height: 3000, close() {} } as ImageBitmap;
    });

    const result = await compressImageForStash(makeFile(4_000_000));

    expect(result.ok && result.image.mimeType).toBe("image/webp");
    expect(workers).toHaveLength(1);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("re-encodes an oversized image to WebP within the budget", async () => {
    const { close, fillRect } = stubCanvasPipeline(() => 120_000);

    const result = await compressImageForStash(makeFile(4_000_000));

    expect(result.ok).toBe(true);
    expect(result.ok && result.image.recompressed).toBe(true);
    expect(result.ok && result.image.mimeType).toBe("image/webp");
    expect(result.ok && result.image.dataUrl.length <= MAX_STASH_IMAGE_DATA_URL_CHARS).toBe(true);
    expect(result.ok && result.image.sizeBytes).toBeLessThan(4_000_000);
    expect(fillRect).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it("falls back to JPEG with a white matte when WebP encoding is unavailable", async () => {
    const { fillRect } = stubCanvasPipeline(() => 120_000, { supportsWebp: false });

    const result = await compressImageForStash(makeFile(4_000_000));

    expect(result.ok && result.image.recompressed).toBe(true);
    expect(result.ok && result.image.mimeType).toBe("image/jpeg");
    expect(fillRect).toHaveBeenCalled();
  });

  it("steps quality down until the encoded image fits", async () => {
    const { close } = stubCanvasPipeline((quality) => (quality <= 0.68 ? 400_000 : 3_000_000));

    const result = await compressImageForStash(makeFile(9_000_000));

    expect(result.ok && result.image.recompressed).toBe(true);
    expect(result.ok && result.image.dataUrl.length <= MAX_STASH_IMAGE_DATA_URL_CHARS).toBe(true);
    expect(close).toHaveBeenCalled();
  });

  it("reports too-large when even the smallest encoding overflows the budget", async () => {
    const { close } = stubCanvasPipeline(() => 8_000_000);

    const result = await compressImageForStash(makeFile(9_000_000));

    expect(result).toEqual({ ok: false, reason: "too-large" });
    expect(close).toHaveBeenCalled();
  });

  it("reports unreadable when the image fails to decode", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => {
        throw new Error("corrupt image");
      }),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return null;
        }
      },
    );

    expect(await compressImageForStash(makeFile(4_000_000))).toEqual({
      ok: false,
      reason: "unreadable",
    });
  });

  it("compressImageToByteLimit refuses sources above the decode-safety ceiling", async () => {
    const bitmapSpy = vi.fn();
    vi.stubGlobal("createImageBitmap", bitmapSpy);

    const result = await compressImageToByteLimit(
      makeFile(MAX_COMPRESSIBLE_SOURCE_BYTES + 1),
      10 * 1024 * 1024,
    );

    expect(result).toEqual({ ok: false, reason: "too-large" });
    expect(bitmapSpy).not.toHaveBeenCalled();
  });
});

describe("composer image thumbnails", () => {
  it("gives the compressed file its source's thumbnail without decoding it again", async () => {
    stubCanvasPipeline(() => 3);
    const source = makeFile(3);
    const compressed = makeFile(2, "image/webp");
    // Compression can finish before the placeholder's thumbnail does.
    const pendingThumbnail = createComposerImageThumbnail(source);

    await inheritComposerImageThumbnail(source, compressed);

    const sourceThumbnail = await pendingThumbnail;
    expect(sourceThumbnail).toMatch(/^data:image\/png;base64,/);
    expect(readComposerImageThumbnail(compressed)).toBe(sourceThumbnail);
    expect(await createComposerImageThumbnail(compressed)).toBe(sourceThumbnail);
    expect(createImageBitmap).toHaveBeenCalledTimes(1);
  });
});

describe("HEIC attachment preparation", () => {
  it.each([
    ["a thread", undefined],
    ["a Kin chat", KIN_CHAT_PHOTO_MAX_EDGE],
  ])(
    "shares the native decode with its thumbnail in %s, before JPEG encoding finishes",
    async (_, edge) => {
      const { close } = stubCanvasPipeline(() => 3);
      let finishEncoding!: (blob: Blob) => void;
      const jpeg = new Promise<Blob>((resolve) => {
        finishEncoding = resolve;
      });
      const Canvas = globalThis.OffscreenCanvas;
      vi.stubGlobal(
        "OffscreenCanvas",
        class extends Canvas {
          override convertToBlob(options?: ImageEncodeOptions) {
            return options?.type === "image/jpeg" ? jpeg : super.convertToBlob(options);
          }
        },
      );
      const original = makeHeicFile();
      const preparation = prepareImageForAttachment(original, 1024, edge);
      const queued = prepareImageForAttachment(makeHeicFile({ name: "next.heic" }), 1024, edge);
      const results = Promise.all([preparation, queued]);
      try {
        const thumbnail = await createComposerImageThumbnail(original);
        expect(thumbnail).toMatch(/^data:image\/png;base64,/);
        expect(mocks.heicTo).not.toHaveBeenCalled();
        expect(createImageBitmap).toHaveBeenCalledTimes(1);
        expect(close).not.toHaveBeenCalled();
      } finally {
        finishEncoding(new Blob([new Uint8Array(4)], { type: "image/jpeg" }));
        await results;
      }
      const [result, next] = await results;
      expect(result.ok && result.file.type).toBe("image/jpeg");
      expect(result.ok && result.file.size).toBe(4);
      expect(next.ok).toBe(true);
      expect(close).toHaveBeenCalledTimes(2);
    },
  );

  it("converts a HEIC photo with a missing MIME type into a named JPEG", async () => {
    const original = makeHeicFile({
      name: "IMG_1234.HEIC",
      type: "",
      lastModified: 123,
    });
    const { close } = stubCanvasPipeline(() => 4);
    vi.mocked(createImageBitmap).mockRejectedValue(new Error("HEIC is not supported natively"));
    mocks.heicTo.mockResolvedValueOnce({ width: 4000, height: 3000, close });

    const result = await prepareImageForAttachment(original, 1024);

    expect(mocks.heicTo).toHaveBeenCalledWith({
      blob: original,
      type: "bitmap",
    });
    expect(result.ok && result.file.name).toBe("IMG_1234.jpg");
    expect(result.ok && result.file.type).toBe("image/jpeg");
    expect(result.ok && result.file.size).toBe(4);
    expect(result.ok && result.file.lastModified).toBe(123);
    expect(result.ok && result.recompressed).toBe(true);
  });

  it.each([
    ["a thread's 2000px", undefined, { width: 2000, height: 1500 }],
    ["a Kin chat's 3200px", KIN_CHAT_PHOTO_MAX_EDGE, { width: 3200, height: 2400 }],
  ])("resizes decoded HEIC pixels to %s before encoding the JPEG", async (_, edge, size) => {
    const original = makeHeicFile({
      name: "large.heic",
      type: "image/heic",
    });
    const { close, canvasSizes } = stubCanvasPipeline(() => 200_000);
    vi.mocked(createImageBitmap).mockRejectedValue(new Error("HEIC is not supported natively"));
    mocks.heicTo.mockResolvedValueOnce({ width: 4000, height: 3000, close });

    const result = await prepareImageForAttachment(original, 1_000_000, edge);

    expect(result.ok && result.file.name).toBe("large.jpg");
    expect(result.ok && result.file.type).toBe("image/jpeg");
    expect(result.ok && result.file.size).toBeLessThanOrEqual(1_000_000);
    expect(close).toHaveBeenCalledTimes(1);
    expect(createImageBitmap).toHaveBeenCalledTimes(1);
    expect(canvasSizes).toEqual([size, { width: 256, height: 256 }]);
  });

  it("rejects oversized HEIC dimensions before loading the decoder", async () => {
    const original = makeHeicFile({ width: 16_000, height: 4001 });

    expect(await prepareImageForAttachment(original, 1024)).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(mocks.heicTo).not.toHaveBeenCalled();
  });

  it("finds HEIC metadata after a top-level box larger than the metadata read limit", async () => {
    const original = makeHeicFile({ paddingBytes: 2 * 1024 * 1024 });
    const { close } = stubCanvasPipeline(() => 4);
    vi.mocked(createImageBitmap).mockRejectedValue(new Error("HEIC is not supported natively"));
    mocks.heicTo.mockResolvedValueOnce({ width: 4000, height: 3000, close });

    const result = await prepareImageForAttachment(original, 1024);

    expect(mocks.heicTo).toHaveBeenCalledTimes(1);
    expect(result.ok && result.file.type).toBe("image/jpeg");
  });

  it("rejects unsafe HEIC sources before loading the decoder", async () => {
    const original = new File(["photo"], "large.heic", { type: "image/heic" });
    Object.defineProperty(original, "size", { value: MAX_COMPRESSIBLE_SOURCE_BYTES + 1 });

    expect(await prepareImageForAttachment(original, 1024)).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(mocks.heicTo).not.toHaveBeenCalled();
  });
});

describe("attachment max edge", () => {
  const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const u16 = (n: number) => [(n >>> 8) & 0xff, n & 0xff];
  const pngHeader = (width: number, height: number) => [
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...u32(13),
    0x49,
    0x48,
    0x44,
    0x52,
    ...u32(width),
    ...u32(height),
    8,
    6,
    0,
    0,
    0,
  ];
  const jpegHeader = (width: number, height: number) => [
    0xff,
    0xd8,
    0xff,
    0xc0,
    ...u16(17),
    8,
    ...u16(height),
    ...u16(width),
  ];
  const image = (header: number[], name: string, type: string) =>
    new File([new Uint8Array([...header, ...new Uint8Array(2048).fill(7)])], name, { type });

  function stubDecoder(bitmapSize: { width: number; height: number }) {
    const decode = vi.fn(async () => ({ ...bitmapSize, close: vi.fn() }));
    const canvases: Array<{ width: number; height: number }> = [];
    const encodes: Array<{ type: string; quality: number }> = [];
    const fillRect = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(width: number, height: number) {
          canvases.push({ width, height });
        }
        getContext() {
          return { fillRect, drawImage: vi.fn() };
        }
        async convertToBlob(options: { type: string; quality: number }) {
          encodes.push(options);
          return new Blob([new Uint8Array(500_000)], { type: options.type });
        }
      },
    );
    return { decode, canvases, encodes, fillRect };
  }

  it("scales a large PNG screenshot under the byte cap to 2000px and keeps it a PNG", async () => {
    const { decode, canvases, encodes, fillRect } = stubDecoder({ width: 3024, height: 1964 });
    const original = image(pngHeader(3024, 1964), "shot.png", "image/png");

    const result = await prepareImageForAttachment(original, 10 * 1024 * 1024);

    expect(decode).toHaveBeenCalledExactlyOnceWith(original, { imageOrientation: "from-image" });
    expect(canvases).toEqual([{ width: 2000, height: 1299 }]);
    expect(encodes.map(({ type }) => type)).toEqual(["image/png"]);
    expect(fillRect).not.toHaveBeenCalled();
    expect(result.ok && result.recompressed).toBe(true);
    expect(result.ok && result.imageSize).toEqual({ width: 2000, height: 1299 });
    expect(result.ok && result.file.name).toBe("shot.png");
    expect(result.ok && result.file.type).toBe("image/png");
  });

  it.each([
    ["a thread's 2000px", undefined, { width: 1500, height: 2000 }],
    ["a Kin chat's 3200px", KIN_CHAT_PHOTO_MAX_EDGE, { width: 2400, height: 3200 }],
  ])(
    "scales a rotated JPEG by its displayed size to %s and keeps it a JPEG",
    async (_, edge, size) => {
      const { canvases, encodes } = stubDecoder({ width: 3024, height: 4032 });
      const original = image(jpegHeader(4032, 3024), "photo.jpg", "image/jpeg");

      const result = await prepareImageForAttachment(original, 10 * 1024 * 1024, edge);

      expect(canvases).toEqual([size]);
      expect(encodes).toEqual([{ type: "image/jpeg", quality: 0.92 }]);
      expect(result.ok && result.file.type).toBe("image/jpeg");
      expect(result.ok && result.imageSize).toEqual(size);
    },
  );

  it.each([
    { label: "a 2000px PNG", header: pngHeader(2000, 1200), type: "image/png", edge: undefined },
    {
      label: "a 3000px GIF",
      header: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0xb8, 0x0b, 0x10, 0x04],
      type: "image/gif",
      edge: undefined,
    },
    {
      label: "a 3000px JPEG in a Kin chat",
      header: jpegHeader(3000, 2250),
      type: "image/jpeg",
      edge: KIN_CHAT_PHOTO_MAX_EDGE,
    },
  ])("passes $label through without decoding it", async ({ header, type, edge }) => {
    const { decode } = stubDecoder({ width: 3000, height: 1040 });
    const original = image(header, "image", type);

    const result = await prepareImageForAttachment(original, 10 * 1024 * 1024, edge);

    expect(result.ok && result.file).toBe(original);
    expect(result.ok && result.recompressed).toBe(false);
    expect(decode).not.toHaveBeenCalled();
  });
});

describe("snapshot coordinates after compression", () => {
  const source: SnapShotSource = {
    kind: "snap-shot",
    capturedAt: "2026-09-01T00:00:00.000Z",
    appName: "Editor",
    windowTitle: "main.ts",
    accessibility: {
      format: "element-tree",
      coordinateSpace: "captured-image",
      imageSize: { width: 2560, height: 1600 },
      truncated: false,
      root: {
        role: "window",
        bounds: { x: 0, y: 0, width: 2560, height: 1600 },
        children: [
          {
            role: "button",
            name: "Save",
            bounds: { x: 2400, y: 1400, width: 100, height: 100 },
            children: [],
          },
          { role: "static_text", name: "Untitled", bounds: null, children: [] },
        ],
      },
    },
  };

  it.each(["stash", "delivery"])(
    "rescales the source and restores it with the compressed %s image",
    async (path) => {
      stubCanvasPipeline(() => 100);
      vi.stubGlobal(
        "createImageBitmap",
        vi.fn(async () => ({ width: 2560, height: 1600, close: vi.fn() })),
      );
      const original = makeFile(2000);
      const compressed =
        path === "stash"
          ? await compressImageForStash(original, 1000)
          : await compressImageToByteLimit(original, 1000);
      expect(compressed.ok).toBe(true);
      if (!compressed.ok) throw new Error("Compression failed");
      const image =
        "image" in compressed
          ? compressed.image
          : {
              ...compressed,
              mimeType: compressed.file.type,
              sizeBytes: compressed.file.size,
              dataUrl: `data:${compressed.file.type};base64,${Buffer.from(await compressed.file.arrayBuffer()).toString("base64")}`,
            };
      expect(image.imageSize).toEqual({ width: 2000, height: 1250 });
      const resized = resizeSnapShotSource(source, image.imageSize);
      const [restored] = hydrateImagesFromPersisted([
        {
          id: "capture",
          name: "window.webp",
          mimeType: image.mimeType,
          sizeBytes: image.sizeBytes,
          dataUrl: image.dataUrl,
          source: resized,
        },
      ]);
      expect(restored?.source?.accessibility).toMatchObject({
        imageSize: { width: 2000, height: 1250 },
        root: {
          bounds: { x: 0, y: 0, width: 2000, height: 1250 },
          children: [{ bounds: { x: 1875, y: 1094, width: 78, height: 78 } }, { bounds: null }],
        },
      });
      expect(source.accessibility).toMatchObject({ imageSize: { width: 2560, height: 1600 } });
    },
  );
});

describe("readImageColorSpace", () => {
  function displayP3IccProfile(): Uint8Array {
    const primaries = [
      [0x7258595a, 0.5151, 0.2412, -0.0011],
      [0x6758595a, 0.292, 0.6922, 0.0419],
      [0x6258595a, 0.1571, 0.0666, 0.7841],
    ];
    const profile = new DataView(new ArrayBuffer(132 + primaries.length * 32));
    profile.setUint32(128, primaries.length);
    primaries.forEach(([signature, ...xyz], index) => {
      const tag = 132 + primaries.length * 12 + index * 20;
      profile.setUint32(132 + index * 12, signature!);
      profile.setUint32(136 + index * 12, tag);
      profile.setUint32(140 + index * 12, 20);
      profile.setUint32(tag, 0x58595a20);
      xyz.forEach((value, axis) => profile.setInt32(tag + 8 + axis * 4, Math.round(value * 65536)));
    });
    return new Uint8Array(profile.buffer);
  }

  function jpegIccSegment(sequence: number, count: number, chunk: Uint8Array): number[] {
    const payload = [
      ..."ICC_PROFILE\0".split("").map((char) => char.charCodeAt(0)),
      sequence,
      count,
      ...chunk,
    ];
    const length = payload.length + 2;
    return [0xff, 0xe2, length >> 8, length & 0xff, ...payload];
  }

  const jpeg = (...prefix: number[]) =>
    new Blob([
      new Uint8Array([
        0xff,
        0xd8,
        ...prefix,
        ...jpegIccSegment(1, 1, displayP3IccProfile()),
        0xff,
        0xd9,
      ]),
    ]);

  it("skips JPEG fill bytes and standalone markers before the ICC profile", async () => {
    await expect(readImageColorSpace(jpeg())).resolves.toBe("display-p3");
    await expect(readImageColorSpace(jpeg(0xff))).resolves.toBe("display-p3");
    await expect(readImageColorSpace(jpeg(0xff, 0x01, 0xff, 0xd0))).resolves.toBe("display-p3");
  });

  it("assembles JPEG ICC profile chunks by sequence number, not file order", async () => {
    const profile = displayP3IccProfile();
    const first = jpegIccSegment(1, 2, profile.subarray(0, 120));
    const second = jpegIccSegment(2, 2, profile.subarray(120));
    const jpegFrom = (...segments: number[][]) =>
      new Blob([new Uint8Array([0xff, 0xd8, ...segments.flat(), 0xff, 0xd9])]);

    await expect(readImageColorSpace(jpegFrom(first, second))).resolves.toBe("display-p3");
    await expect(readImageColorSpace(jpegFrom(second, first))).resolves.toBe("display-p3");
    const stray = jpegIccSegment(0, 1, profile.subarray(0, 4));
    await expect(readImageColorSpace(jpegFrom(stray, second, first))).resolves.toBe("display-p3");
    await expect(readImageColorSpace(jpegFrom(second))).resolves.toBe("srgb");
  });
});
