import * as NodeZlib from "node:zlib";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  compressImageToByteLimit,
  fileNameForMimeType,
  prepareImageForAttachment,
} from "./imageCompression.ts";
import { readImageColorSpace } from "./imageCompressionCanvas.ts";

describe("fileNameForMimeType", () => {
  // Attachment names allow at most 255 characters, and ".webp" is one longer than ".png".
  it("keeps the name of a PNG converted to WebP within the limit", () => {
    assert.strictEqual(
      fileNameForMimeType(`${"a".repeat(251)}.png`, "image/webp"),
      `${"a".repeat(250)}.webp`,
    );
    assert.strictEqual(
      fileNameForMimeType(`${"a".repeat(249)}😀.png`, "image/webp"),
      `${"a".repeat(249)}.webp`,
    );
  });
});

describe("prepareImageForAttachment", () => {
  it.each([false, true])(
    "attaches a file with no image header only if it decodes: %s, as apps/web (#53677)",
    async (decodes) => {
      vi.stubGlobal("createImageBitmap", async () => {
        if (!decodes) throw new Error("The source image could not be decoded.");
        return { width: 800, height: 600, close: () => {} };
      });
      try {
        const original = new File(["<!doctype html><title>404</title>"], "shot.png", {
          type: "image/png",
        });
        assert.deepStrictEqual(
          await prepareImageForAttachment(original, 10 * 1024 * 1024),
          decodes
            ? { ok: true, file: original, recompressed: false }
            : { ok: false, reason: "unreadable" },
        );
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("rejects a PNG whose header reads but whose data fails to decode, as apps/web (#53877)", async () => {
    vi.stubGlobal("createImageBitmap", async () => {
      throw new Error("The source image could not be decoded.");
    });
    try {
      // A PNG signature and IHDR for 800x600, cut off before any image data.
      const header = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0,
        0x03, 0x20, 0, 0, 0x02, 0x58, 8, 6, 0, 0, 0,
      ]);
      const truncated = new File([header], "shot.png", { type: "image/png" });
      assert.deepStrictEqual(await prepareImageForAttachment(truncated, 10 * 1024 * 1024), {
        ok: false,
        reason: "unreadable",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("image attachment resizing turned off, as apps/web (#52130)", () => {
  const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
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
  const sized = (bytes: number) =>
    new File([new Uint8Array(bytes).fill(7)], "shot.png", { type: "image/png" });

  /** Encodes past `maxEncodableEdge` come out at 12 MB, over a 10 MB budget. */
  function stubDecoder(bitmapSize: { width: number; height: number }, maxEncodableEdge = Infinity) {
    const canvases: Array<{ width: number; height: number }> = [];
    vi.stubGlobal("createImageBitmap", async () => ({ ...bitmapSize, close: () => {} }));
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(
          readonly width: number,
          readonly height: number,
        ) {
          canvases.push({ width, height });
        }
        getContext() {
          return { fillRect: () => {}, drawImage: () => {} };
        }
        async convertToBlob(options: { type: string }) {
          const bytes =
            Math.max(this.width, this.height) > maxEncodableEdge ? 12 * 1024 * 1024 : 500_000;
          return new Blob([new Uint8Array(bytes)], { type: options.type });
        }
      },
    );
    return canvases;
  }

  it("keeps an image over 2000px untouched", async () => {
    const canvases = stubDecoder({ width: 3024, height: 4032 });
    try {
      const original = new File(
        [new Uint8Array([...pngHeader(3024, 4032), ...new Uint8Array(2048).fill(7)])],
        "tall.png",
        { type: "image/png" },
      );
      const result = await prepareImageForAttachment(original, 10 * 1024 * 1024, {
        resize: false,
      });
      assert.deepStrictEqual(result, { ok: true, file: original, recompressed: false });
      assert.deepStrictEqual(canvases, []);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("re-encodes an oversized file at its original dimensions first", async () => {
    const canvases = stubDecoder({ width: 3200, height: 2400 });
    try {
      const result = await compressImageToByteLimit(sized(12 * 1024 * 1024), 10 * 1024 * 1024, {
        resize: false,
      });
      assert.isTrue(result.ok && result.recompressed);
      assert.deepStrictEqual(result.ok && result.imageSize, { width: 3200, height: 2400 });
      assert.deepStrictEqual(canvases, [{ width: 3200, height: 2400 }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps shrinking down to the 2000px steps when larger encodings miss the budget", async () => {
    const canvases = stubDecoder({ width: 8000, height: 6000 }, 2000);
    try {
      const result = await compressImageToByteLimit(sized(15 * 1024 * 1024), 10 * 1024 * 1024, {
        resize: false,
      });
      assert.isTrue(result.ok && result.recompressed);
      assert.deepStrictEqual(result.ok && result.imageSize, { width: 2000, height: 1500 });
      assert.deepStrictEqual(canvases, [
        { width: 8000, height: 6000 },
        { width: 6000, height: 4500 },
        { width: 4400, height: 3300 },
        { width: 2000, height: 1500 },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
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
  ] as const)("resolves PNG %s as %s, as apps/web (#56013)", async (_, expected, chunks) => {
    assert.strictEqual(await readImageColorSpace(pngFrom(...chunks)), expected);
  });
});
