import { describe, expect, it, vi } from "vite-plus/test";

import { MAX_FAVICON_RESPONSE_BYTES, captureFavicon, sourceDimensions } from "./FaviconCapture.ts";

const PNG = "data:image/png;base64,cG5n";

function sourcePng(
  width: number,
  height: number,
  options?: { readonly chunkLength?: number; readonly chunkType?: string },
): Buffer {
  const buffer = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buffer);
  buffer.writeUInt32BE(options?.chunkLength ?? 13, 8);
  buffer.write(options?.chunkType ?? "IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

const SOURCE_PNG = sourcePng(1, 1);
const SOURCE_PNG_URL = `data:image/png;base64,${SOURCE_PNG.toString("base64")}`;

function sourceGif(
  width: number,
  height: number,
  frameWidth = width,
  frameHeight = height,
  additionalFrames: ReadonlyArray<{
    readonly left?: number;
    readonly top?: number;
    readonly width: number;
    readonly height: number;
  }> = [],
): Buffer {
  const frames = [{ width: frameWidth, height: frameHeight }, ...additionalFrames];
  const buffer = Buffer.alloc(13 + frames.length * 12 + 1);
  buffer.write("GIF89a", 0, "ascii");
  buffer.writeUInt16LE(width, 6);
  buffer.writeUInt16LE(height, 8);
  let offset = 13;
  for (const frame of frames) {
    buffer[offset] = 0x2c;
    buffer.writeUInt16LE(frame.left ?? 0, offset + 1);
    buffer.writeUInt16LE(frame.top ?? 0, offset + 3);
    buffer.writeUInt16LE(frame.width, offset + 5);
    buffer.writeUInt16LE(frame.height, offset + 7);
    offset += 10;
    buffer[offset] = 2;
    buffer[offset + 1] = 0;
    offset += 2;
  }
  buffer[offset] = 0x3b;
  return buffer;
}

function sourceJpeg(
  width: number,
  height: number,
  orientations: number | ReadonlyArray<number> = [],
): Buffer {
  const frame = Buffer.from([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x07,
    0x08,
    height >>> 8,
    height & 0xff,
    width >>> 8,
    width & 0xff,
  ]);
  const app1Segments = (typeof orientations === "number" ? [orientations] : orientations).map(
    (orientation) => sourceJpegExifSegment([orientation]),
  );
  return Buffer.concat([frame.subarray(0, 2), ...app1Segments, frame.subarray(2)]);
}

function sourceJpegApp1Segment(payload: Buffer): Buffer {
  const app1 = Buffer.alloc(4 + payload.byteLength);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(payload.byteLength + 2, 2);
  payload.copy(app1, 4);
  return app1;
}

function sourceJpegExifSegment(
  orientations: ReadonlyArray<number>,
  options?: {
    readonly byteOrder?: "II" | "MM";
    readonly magic?: number;
    readonly padding?: number;
  },
): Buffer {
  const exif = Buffer.alloc(20 + orientations.length * 12);
  exif.write("Exif\0\0", 0, "binary");
  exif[5] = options?.padding ?? 0;
  const littleEndian = options?.byteOrder !== "MM";
  exif.write(littleEndian ? "II" : "MM", 6, "ascii");
  const writeUInt16 = (value: number, offset: number) =>
    littleEndian ? exif.writeUInt16LE(value, offset) : exif.writeUInt16BE(value, offset);
  const writeUInt32 = (value: number, offset: number) =>
    littleEndian ? exif.writeUInt32LE(value, offset) : exif.writeUInt32BE(value, offset);
  writeUInt16(options?.magic ?? 42, 8);
  writeUInt32(8, 10);
  writeUInt16(orientations.length, 14);
  orientations.forEach((orientation, index) => {
    const entryOffset = 16 + index * 12;
    writeUInt16(0x0112, entryOffset);
    writeUInt16(3, entryOffset + 2);
    writeUInt32(1, entryOffset + 4);
    writeUInt16(orientation, entryOffset + 8);
  });
  return sourceJpegApp1Segment(exif);
}

function sourceDibInfo(
  width: number,
  height: number,
  headerSize = 40,
  byteLength = headerSize,
): Buffer {
  const buffer = Buffer.alloc(byteLength);
  buffer.writeUInt32LE(headerSize, 0);
  buffer.writeInt32LE(width, 4);
  buffer.writeInt32LE(height, 8);
  return buffer;
}

function sourceDibCore(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(12);
  buffer.writeUInt32LE(12, 0);
  buffer.writeUInt16LE(width, 4);
  buffer.writeUInt16LE(height, 6);
  return buffer;
}

function sourceWebpLossless(width: number, height: number, byteLength = 26): Buffer {
  const buffer = Buffer.alloc(byteLength);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(byteLength - 8, 4);
  buffer.write("WEBP", 8, "ascii");
  buffer.write("VP8L", 12, "ascii");
  buffer.writeUInt32LE(byteLength - 20, 16);
  buffer[20] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buffer.writeUInt32LE(packed >>> 0, 21);
  return buffer;
}

function sourceIco(
  embedded:
    | Buffer
    | ReadonlyArray<{ readonly data: Buffer; readonly width?: number; readonly height?: number }>,
): Buffer {
  const entries = Buffer.isBuffer(embedded) ? [{ data: embedded }] : embedded;
  const headerSize = 6 + entries.length * 16;
  const totalLength = headerSize + entries.reduce((sum, entry) => sum + entry.data.byteLength, 0);
  const buffer = Buffer.alloc(totalLength);
  buffer.writeUInt16LE(1, 2);
  buffer.writeUInt16LE(entries.length, 4);
  let dataOffset = headerSize;
  entries.forEach((entry, index) => {
    const dirOffset = 6 + index * 16;
    buffer[dirOffset] = entry.width ?? 0;
    buffer[dirOffset + 1] = entry.height ?? 0;
    buffer.writeUInt32LE(entry.data.byteLength, dirOffset + 8);
    buffer.writeUInt32LE(dataOffset, dirOffset + 12);
    entry.data.copy(buffer, dataOffset);
    dataOffset += entry.data.byteLength;
  });
  return buffer;
}

function makeUnsafePng(): Buffer {
  return sourcePng(4096, 4096);
}

function makeWebContents(options?: {
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly rasterize?: (code: string) => Promise<unknown>;
}) {
  const fetch = vi.fn(
    options?.fetch ??
      (async () =>
        new Response(new Uint8Array(SOURCE_PNG), {
          headers: { "content-type": "image/png" },
        })),
  );
  const executeJavaScriptInIsolatedWorld = vi.fn(
    async (_worldId: number, scripts: ReadonlyArray<{ readonly code: string }>) =>
      options?.rasterize ? options.rasterize(scripts[0]?.code ?? "") : PNG,
  );
  return {
    webContents: {
      session: { fetch },
      executeJavaScriptInIsolatedWorld,
    } as never,
    executeJavaScriptInIsolatedWorld,
    fetch,
  };
}

describe("captureFavicon", () => {
  it.each([
    {
      label: "same-origin",
      pageUrl: "https://example.com/page",
      faviconUrl: "https://example.com/favicon.png",
      credentials: "include",
    },
    {
      label: "cross-origin",
      pageUrl: "https://example.com/page",
      faviconUrl: "https://cdn.example.net/favicon.png",
      credentials: "omit",
    },
  ])("uses the explicit credential policy for $label requests", async (testCase) => {
    const { webContents, fetch } = makeWebContents();
    const result = await captureFavicon({
      webContents,
      pageUrl: testCase.pageUrl,
      candidates: [testCase.faviconUrl],
      signal: new AbortController().signal,
    });

    expect(result).toEqual({ kind: "captured", dataUrl: PNG });
    expect(fetch).toHaveBeenCalledWith(
      testCase.faviconUrl,
      expect.objectContaining({ credentials: testCase.credentials, redirect: "error" }),
    );
  });

  it("decodes base64 and percent-encoded inline images without fetching", async () => {
    const { webContents, fetch, executeJavaScriptInIsolatedWorld } = makeWebContents();
    const percentEncodedPng = [...SOURCE_PNG]
      .map((byte) => `%${byte.toString(16).padStart(2, "0")}`)
      .join("");

    for (const candidate of [SOURCE_PNG_URL, `data:image/png,${percentEncodedPng}`]) {
      expect(
        await captureFavicon({
          webContents,
          pageUrl: "https://example.com/page",
          candidates: [candidate],
          signal: new AbortController().signal,
        }),
      ).toEqual({ kind: "captured", dataUrl: PNG });
    }

    expect(fetch).not.toHaveBeenCalled();
    expect(executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(2);
  });

  it("matches Chromium handling of wrapped base64, parameter spaces, fragments, and padding", async () => {
    const { webContents, fetch, executeJavaScriptInIsolatedWorld } = makeWebContents();
    const run = (candidate: string) =>
      captureFavicon({
        webContents,
        pageUrl: "https://example.com/page",
        candidates: [candidate],
        signal: new AbortController().signal,
      });
    const twoPadBase64 = Buffer.concat([SOURCE_PNG, Buffer.from([0])]).toString("base64");
    const accepted = [
      `data:image/png;base64,%0A      ${twoPadBase64.slice(0, 12)}\r\n\t\f ${twoPadBase64.slice(12)}`,
      `data:image/png; base64 ,${twoPadBase64}`,
      `data:image/png;base64,${twoPadBase64}#icon`,
      `data:image/png;base64,${twoPadBase64.slice(0, -2)}= =`,
      `data:image/png;base64,${twoPadBase64.slice(0, -2)}`,
    ];
    for (const candidate of accepted) {
      expect(await run(candidate)).toEqual({ kind: "captured", dataUrl: PNG });
    }
    for (const candidate of [
      `data:image/png;base64,\v${twoPadBase64}`,
      `data:image/png;base64,%ZZ${twoPadBase64}`,
      `data:image/png;base64,${twoPadBase64.slice(0, -1)}`,
      "data:image/png;base64,AQ=",
    ]) {
      expect(await run(candidate)).toEqual({ kind: "none" });
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(accepted.length);
  });

  it("rejects and cancels an oversized streamed response", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_FAVICON_RESPONSE_BYTES));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });
    const { webContents, executeJavaScriptInIsolatedWorld } = makeWebContents({
      fetch: async () => new Response(body, { headers: { "content-type": "image/png" } }),
    });

    expect(
      await captureFavicon({
        webContents,
        pageUrl: "https://example.com/page",
        candidates: ["https://example.com/favicon.png"],
        signal: new AbortController().signal,
      }),
    ).toEqual({ kind: "none" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
  });

  it.each([
    ["GIF", "image/gif", sourceGif(4096, 4096)],
    ["JPEG", "image/jpeg", sourceJpeg(4096, 4096)],
    ["ICO with PNG", "image/x-icon", sourceIco(makeUnsafePng())],
    ["ICO with truncated DIB header", "image/x-icon", sourceIco(sourceDibInfo(16, 32, 40, 12))],
    ["PNG with non-IHDR chunk", "image/png", sourcePng(16, 16, { chunkType: "IDAT" })],
    ["PNG with wrong IHDR length", "image/png", sourcePng(16, 16, { chunkLength: 12 })],
    ["SVG", "image/svg+xml", Buffer.from('<svg width="1" height="1"/>')],
  ])("rejects unsafe or unsupported %s before rasterization", async (_label, mime, buffer) => {
    const { webContents, executeJavaScriptInIsolatedWorld } = makeWebContents();
    const candidate = `data:${mime};base64,${buffer.toString("base64")}`;
    expect(
      await captureFavicon({
        webContents,
        pageUrl: "https://example.com/page",
        candidates: [candidate],
        signal: new AbortController().signal,
      }),
    ).toEqual({ kind: "none" });
    expect(executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
  });

  it("halves ICO-embedded DIB heights with integer division and rejects malformed DIB headers", async () => {
    const maxDirDib = sourceIco([{ data: sourceDibInfo(256, 512), width: 0, height: 0 }]);
    expect(sourceDimensions(maxDirDib, 256 * 256)).toEqual({ width: 256, height: 256 });
    expect(
      sourceDimensions(
        sourceIco([{ data: sourceDibInfo(256, 514), width: 0, height: 0 }]),
        256 * 256,
      ),
    ).toBeNull();

    const oddHeightIco = sourceIco([{ data: sourceDibInfo(16, 33), width: 16, height: 16 }]);
    expect(sourceDimensions(oddHeightIco)).toEqual({ width: 16, height: 16 });
    expect(
      sourceDimensions(sourceIco([{ data: sourceDibInfo(16, 31), width: 16, height: 15 }])),
    ).toEqual({ width: 16, height: 15 });
    expect(
      sourceDimensions(
        sourceIco([
          { data: sourceDibInfo(32, 64), width: 32, height: 32 },
          { data: sourceDibInfo(16, 33), width: 16, height: 16 },
        ]),
      ),
    ).toEqual({ width: 32, height: 32 });
    expect(
      sourceDimensions(sourceIco([{ data: sourceDibInfo(32, -33), width: 32, height: 16 }])),
    ).toEqual({ width: 32, height: 16 });
    expect(
      sourceDimensions(sourceIco([{ data: sourceDibCore(32, 32), width: 32, height: 16 }])),
    ).toEqual({ width: 32, height: 16 });

    expect(
      sourceDimensions(sourceIco([{ data: sourceDibInfo(16, 1), width: 16, height: 1 }])),
    ).toBeNull();
    expect(sourceDimensions(sourceIco(sourceDibInfo(16, 32, 108, 40)))).toBeNull();
    expect(sourceDimensions(sourceIco(sourceDibInfo(-16, 32)))).toBeNull();
    expect(
      sourceDimensions(sourceIco(sourceDibInfo(1, -2_147_483_648)), Number.MAX_SAFE_INTEGER),
    ).toBeNull();

    let rasterCode = "";
    const { webContents } = makeWebContents({
      rasterize: async (code) => {
        rasterCode = code;
        return PNG;
      },
    });
    expect(
      await captureFavicon({
        webContents,
        pageUrl: "https://example.com/page",
        candidates: [`data:image/x-icon;base64,${oddHeightIco.toString("base64")}`],
        signal: new AbortController().signal,
      }),
    ).toEqual({ kind: "captured", dataUrl: PNG });
    expect(rasterCode).toContain('"width":16,"height":16');
  });

  it("uses ICO directory dimensions for scaling while validating embedded entries against maxPixels", async () => {
    const mixedPngIco = sourceIco([
      { data: sourcePng(256, 256), width: 0, height: 0 },
      { data: sourcePng(512, 256), width: 16, height: 16 },
    ]);
    expect(sourceDimensions(mixedPngIco)).toEqual({ width: 256, height: 256 });
    expect(
      sourceDimensions(sourceIco([{ data: makeUnsafePng(), width: 16, height: 16 }])),
    ).toBeNull();

    let rasterCode = "";
    const { webContents } = makeWebContents({
      rasterize: async (code) => {
        rasterCode = code;
        return PNG;
      },
    });
    expect(
      await captureFavicon({
        webContents,
        pageUrl: "https://example.com/page",
        candidates: [`data:image/x-icon;base64,${mixedPngIco.toString("base64")}`],
        signal: new AbortController().signal,
      }),
    ).toEqual({ kind: "captured", dataUrl: PNG });
    expect(rasterCode).toContain('"width":256,"height":256');
  });

  it("accepts 25-29 byte lossless VP8L WebP headers while keeping 30-byte checks for VP8/VP8X", async () => {
    const shortVp8l = sourceWebpLossless(32, 16, 26);
    expect(sourceDimensions(shortVp8l)).toEqual({ width: 32, height: 16 });
    expect(sourceDimensions(sourceWebpLossless(1, 1, 25))).toEqual({ width: 1, height: 1 });
    expect(sourceDimensions(shortVp8l.subarray(0, 24))).toBeNull();

    const truncatedVp8 = Buffer.alloc(29);
    truncatedVp8.write("RIFF", 0, "ascii");
    truncatedVp8.write("WEBP", 8, "ascii");
    truncatedVp8.write("VP8 ", 12, "ascii");
    Buffer.from([0x9d, 0x01, 0x2a]).copy(truncatedVp8, 23);
    expect(sourceDimensions(truncatedVp8)).toBeNull();

    let rasterCode = "";
    const { webContents } = makeWebContents({
      rasterize: async (code) => {
        rasterCode = code;
        return PNG;
      },
    });
    expect(
      await captureFavicon({
        webContents,
        pageUrl: "https://example.com/page",
        candidates: [`data:image/webp;base64,${shortVp8l.toString("base64")}`],
        signal: new AbortController().signal,
      }),
    ).toEqual({ kind: "captured", dataUrl: PNG });
    expect(rasterCode).toContain('"width":32,"height":16');
  });
});
