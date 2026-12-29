import * as NodeZlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  compressImageForStash,
  compressImageToByteLimit,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
  MAX_STASH_IMAGE_DATA_URL_CHARS,
  prepareImageForAttachment,
} from "./imageCompression";

import type { SnapShotSource } from "@t3tools/contracts/chatAttachment";
import { hydrateImagesFromPersisted } from "../composerDraftStore";
import { readImageColorSpace } from "./imageCanvas";
import { resizeSnapShotSource } from "./snapShotSource";

const mocks = vi.hoisted(() => ({
  heicTo: vi.fn(),
  beforeDecoder: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("./heicDecoder", () => ({
  loadHeicDecoder: async () => {
    await mocks.beforeDecoder?.();
    return { heicTo: mocks.heicTo };
  },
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
  mocks.beforeDecoder = undefined;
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

describe("HEIC attachment preparation", () => {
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

  function stubDecoder(bitmapSize: { width: number; height: number }, maxEncodableEdge = Infinity) {
    const decode = vi.fn(async () => ({ ...bitmapSize, close: vi.fn() }));
    const canvases: Array<{ width: number; height: number }> = [];
    const encodes: Array<{ type: string; quality: number }> = [];
    const fillRect = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(
          public width: number,
          public height: number,
        ) {
          canvases.push({ width, height });
        }
        getContext() {
          return { fillRect, drawImage: vi.fn() };
        }
        async convertToBlob(options: { type: string; quality: number }) {
          encodes.push(options);
          const bytes =
            Math.max(this.width, this.height) > maxEncodableEdge ? 12 * 1024 * 1024 : 500_000;
          return new Blob([new Uint8Array(bytes)], { type: options.type });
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

  it("scales a rotated JPEG by its displayed size and keeps it a JPEG", async () => {
    const { canvases, encodes } = stubDecoder({ width: 3024, height: 4032 });
    const original = image(jpegHeader(4032, 3024), "photo.jpg", "image/jpeg");

    const result = await prepareImageForAttachment(original, 10 * 1024 * 1024);

    expect(canvases).toEqual([{ width: 1500, height: 2000 }]);
    expect(encodes).toEqual([{ type: "image/jpeg", quality: 0.92 }]);
    expect(result.ok && result.file.type).toBe("image/jpeg");
    expect(result.ok && result.imageSize).toEqual({ width: 1500, height: 2000 });
  });

  it.each([{ label: "a 2000px PNG", header: pngHeader(2000, 1200), type: "image/png" }])(
    "passes $label through unchanged",
    async ({ header, type }) => {
      stubDecoder({ width: 2000, height: 1200 });
      const original = image(header, "image", type);

      const result = await prepareImageForAttachment(original, 10 * 1024 * 1024);

      expect(result.ok && result.file).toBe(original);
      expect(result.ok && result.recompressed).toBe(false);
    },
  );

  it("keeps images over 2000px untouched when resizing is disabled", async () => {
    const { canvases } = stubDecoder({ width: 3024, height: 4032 });
    const original = image(pngHeader(3024, 4032), "tall.png", "image/png");

    const result = await prepareImageForAttachment(original, 10 * 1024 * 1024, { resize: false });

    expect(result.ok && result.file).toBe(original);
    expect(result.ok && result.recompressed).toBe(false);
    expect(canvases).toEqual([]);
  });

  it("reencodes oversized files starting at original dimensions when resizing is disabled", async () => {
    const { canvases } = stubDecoder({ width: 3200, height: 2400 });
    const original = makeFile(12 * 1024 * 1024);

    const result = await compressImageToByteLimit(original, 10 * 1024 * 1024, { resize: false });

    expect(result.ok && result.recompressed).toBe(true);
    expect(result.ok && result.imageSize).toEqual({ width: 3200, height: 2400 });
    expect(canvases).toEqual([{ width: 3200, height: 2400 }]);
  });

  it("keeps shrinking down to 2000px fallback dimensions when resize is disabled and larger encodings exceed budget", async () => {
    const { canvases } = stubDecoder({ width: 8000, height: 6000 }, 2000);

    const result = await compressImageToByteLimit(makeFile(15 * 1024 * 1024), 10 * 1024 * 1024, {
      resize: false,
    });

    expect(result.ok && result.recompressed).toBe(true);
    expect(result.ok && result.imageSize).toEqual({ width: 2000, height: 1500 });
    expect(canvases).toEqual([
      { width: 8000, height: 6000 },
      { width: 6000, height: 4500 },
      { width: 4400, height: 3300 },
      { width: 2000, height: 1500 },
    ]);
  });

  it.each([false, true])("attaches a small PNG only if it decodes: %s", async (decodes) => {
    const { decode } = stubDecoder({ width: 800, height: 600 });
    if (!decodes) decode.mockRejectedValueOnce(new Error("The source image could not be decoded."));
    const original = new File([new Uint8Array(pngHeader(800, 600))], "shot.png", {
      type: "image/png",
    });

    const result = await prepareImageForAttachment(original, 10 * 1024 * 1024);

    expect(result).toEqual(
      decodes
        ? { ok: true, file: original, recompressed: false }
        : { ok: false, reason: "unreadable" },
    );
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

  it("rescales the source and restores it with the compressed delivery image", async () => {
    stubCanvasPipeline(() => 100);
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 2560, height: 1600, close: vi.fn() })),
    );
    const original = makeFile(2000);
    const compressed = await compressImageToByteLimit(original, 1000);
    expect(compressed.ok).toBe(true);
    if (!compressed.ok) throw new Error("Compression failed");
    const image = {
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
  });
});

describe("readImageColorSpace", () => {
  const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const encoder = new TextEncoder();

  function iccProfile(
    primaries: ReadonlyArray<readonly [number, number, number, number]>,
  ): Uint8Array<ArrayBuffer> {
    const profile = new DataView(new ArrayBuffer(132 + primaries.length * 32));
    profile.setUint32(128, primaries.length);
    primaries.forEach(([signature, ...xyz], index) => {
      const tag = 132 + primaries.length * 12 + index * 20;
      profile.setUint32(132 + index * 12, signature);
      profile.setUint32(136 + index * 12, tag);
      profile.setUint32(140 + index * 12, 20);
      profile.setUint32(tag, 0x58595a20);
      xyz.forEach((value, axis) => profile.setInt32(tag + 8 + axis * 4, Math.round(value * 65536)));
    });
    return new Uint8Array(profile.buffer);
  }

  const displayP3Profile = iccProfile([
    [0x7258595a, 0.5151, 0.2412, -0.0011],
    [0x6758595a, 0.292, 0.6922, 0.0419],
    [0x6258595a, 0.1571, 0.0666, 0.7841],
  ]);
  const srgbProfile = iccProfile([
    [0x7258595a, 0.4361, 0.2225, 0.0139],
    [0x6758595a, 0.3851, 0.7169, 0.0971],
    [0x6258595a, 0.1431, 0.0606, 0.7141],
  ]);

  function pngChunk(type: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
    const chunk = new Uint8Array(12 + data.length);
    new DataView(chunk.buffer).setUint32(0, data.length);
    chunk.set(encoder.encode(type), 4);
    chunk.set(data, 8);
    return chunk;
  }

  function iccpChunk(name: string, profile: Uint8Array): Uint8Array<ArrayBuffer> {
    const nameBytes = encoder.encode(name);
    const compressed = NodeZlib.deflateSync(profile);
    const data = new Uint8Array(nameBytes.length + 2 + compressed.length);
    data.set(nameBytes, 0);
    data[nameBytes.length] = 0;
    data[nameBytes.length + 1] = 0;
    data.set(compressed, nameBytes.length + 2);
    return pngChunk("iCCP", data);
  }

  const cicp = (...bytes: number[]) => pngChunk("cICP", new Uint8Array(bytes));
  const idat = () => pngChunk("IDAT", new Uint8Array([0]));
  const pngFrom = (...chunks: Uint8Array<ArrayBuffer>[]) =>
    new Blob([new Uint8Array(pngSignature), ...chunks, idat()]);

  it.each([
    [
      "Display P3 cICP after sRGB iCCP",
      "display-p3",
      [iccpChunk("sRGB", srgbProfile), cicp(12, 13, 0, 1)],
    ],
    [
      "sRGB cICP after Display P3 iCCP",
      "srgb",
      [iccpChunk("Display P3", displayP3Profile), cicp(1, 13, 0, 1)],
    ],
    [
      "narrow-range cICP before Display P3 iCCP",
      "display-p3",
      [cicp(1, 13, 0, 0), iccpChunk("Display P3", displayP3Profile)],
    ],
  ] as const)("resolves PNG %s as %s", async (_, expected, chunks) => {
    await expect(readImageColorSpace(pngFrom(...chunks))).resolves.toBe(expected);
  });
});

describe("attachment preparation timeout", () => {
  let mod: typeof import("./imageCompression");

  beforeEach(async () => {
    vi.resetModules();
    mod = await import("./imageCompression");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("lets a readable HEIC convert after an earlier stalled HEIC times out", async () => {
    vi.useFakeTimers();
    const { close } = stubCanvasPipeline(() => 4);
    vi.mocked(createImageBitmap).mockRejectedValue(new Error("HEIC is not supported natively"));
    mocks.heicTo.mockResolvedValue({ width: 4000, height: 3000, close });

    const stalled = makeHeicFile({ name: "stalled.heic" });
    Object.defineProperty(stalled, "slice", {
      value: () => ({ arrayBuffer: () => new Promise(() => {}) }),
    });
    const readable = makeHeicFile({ name: "readable.heic" });

    const first = mod.prepareImageForAttachment(stalled, 1024);
    const second = mod.prepareImageForAttachment(readable, 1024);
    await vi.advanceTimersByTimeAsync(mod.IMAGE_PREPARATION_TIMEOUT_MS);

    await expect(first).resolves.toEqual({ ok: false, reason: "unreadable" });
    await vi.advanceTimersByTimeAsync(0);
    const result = await second;
    expect(result.ok && result.file.name).toBe("readable.jpg");
  });

  it("does not evict a newer cached HEIC preparation when an older one times out", async () => {
    vi.useFakeTimers();
    let sliceCalls = 0;
    const file = makeHeicFile({ name: "shared.heic" });
    Object.defineProperty(file, "slice", {
      value: () => {
        sliceCalls += 1;
        return { arrayBuffer: () => new Promise(() => {}) };
      },
    });

    const first = mod.prepareImageForAttachment(file, 1024);
    const second = mod.prepareImageForAttachment(file, 1024, { resize: false });
    await vi.advanceTimersByTimeAsync(mod.IMAGE_PREPARATION_TIMEOUT_MS);
    await expect(first).resolves.toEqual({ ok: false, reason: "unreadable" });
    await vi.advanceTimersByTimeAsync(0);
    expect(sliceCalls).toBe(2);

    const retry = mod.prepareImageForAttachment(file, 1024, { resize: false });
    await vi.advanceTimersByTimeAsync(mod.IMAGE_PREPARATION_TIMEOUT_MS);
    await expect(second).resolves.toEqual({ ok: false, reason: "unreadable" });
    await expect(retry).resolves.toEqual({ ok: false, reason: "unreadable" });
    expect(sliceCalls).toBe(2);
  });

  it("does not decode a HEIC whose conversion expired while its read was pending", async () => {
    vi.useFakeTimers();
    const readable = makeHeicFile({ name: "source.heic" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stalled = makeHeicFile({ name: "late.heic" });
    Object.defineProperty(stalled, "slice", {
      value: (start: number, end: number) => ({
        arrayBuffer: async () => {
          await gate;
          return readable.slice(start, end).arrayBuffer();
        },
      }),
    });

    mocks.heicTo.mockClear();
    const pending = mod.prepareImageForAttachment(stalled, 1024);
    await vi.advanceTimersByTimeAsync(mod.IMAGE_PREPARATION_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ ok: false, reason: "unreadable" });

    release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.heicTo).not.toHaveBeenCalled();
  });

  it("does not call the decoder when a HEIC expires while the decoder loads", async () => {
    vi.useFakeTimers();
    const { close } = stubCanvasPipeline(() => 4);
    vi.mocked(createImageBitmap).mockRejectedValue(new Error("HEIC is not supported natively"));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.beforeDecoder = () => gate;
    mocks.heicTo.mockClear();

    const pending = mod.prepareImageForAttachment(makeHeicFile({ name: "late.heic" }), 1024);
    await vi.advanceTimersByTimeAsync(mod.IMAGE_PREPARATION_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ ok: false, reason: "unreadable" });

    release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.heicTo).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it("keeps reporting an oversized HEIC as too-large", async () => {
    const result = await mod.prepareImageForAttachment(
      makeHeicFile({ width: 9000, height: 8000 }),
      1024,
    );
    expect(result).toEqual({ ok: false, reason: "too-large" });
  });

  it("times out a worker task without starting a fallback decode", async () => {
    vi.useFakeTimers();
    let posted = 0;
    vi.stubGlobal(
      "Worker",
      class {
        addEventListener() {}
        postMessage() {
          posted += 1;
        }
        terminate() {}
      },
    );
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 10, height: 10, close() {} })),
    );
    vi.stubGlobal("OffscreenCanvas", vi.fn());

    const pending = mod.compressImageToByteLimit(makeFile(64, "image/jpeg"), 10 * 1024 * 1024);
    await vi.advanceTimersByTimeAsync(mod.IMAGE_PREPARATION_TIMEOUT_MS);

    await expect(pending).resolves.toEqual({ ok: false, reason: "unreadable" });
    expect(posted).toBe(1);
  });

  it("reports an unreadable image when the worker never answers a pending read", async () => {
    vi.useFakeTimers();
    // A dataless file leaves the worker's read pending forever, so no response is ever posted.
    vi.stubGlobal(
      "Worker",
      class {
        addEventListener() {}
        postMessage() {}
        terminate() {}
      },
    );
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 10, height: 10, close() {} })),
    );
    vi.stubGlobal("OffscreenCanvas", vi.fn());

    const pending = mod.prepareImageForAttachment(makeFile(64, "image/jpeg"), 10 * 1024 * 1024);
    await vi.advanceTimersByTimeAsync(mod.IMAGE_PREPARATION_TIMEOUT_MS);

    await expect(pending).resolves.toEqual({ ok: false, reason: "unreadable" });
  });
});
