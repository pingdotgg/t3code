import { setLocale } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { decodeImagePreview } from "./decodeImagePreview";
import workerUrl from "./imageDecode.worker.ts?worker&url";
import photoUrl from "../../../test/fixtures/images/photo.heic?url";

it("decodes HEIC under the desktop content security policy", async () => {
  const bytes = await (await fetch(photoUrl)).arrayBuffer();
  const frame = document.createElement("iframe");
  frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; worker-src 'self' blob:"><script>
    onmessage = async ({ data }) => {
      const url = URL.createObjectURL(new Blob(['import ' + JSON.stringify(data.workerUrl)], { type: 'text/javascript' }));
      const worker = new Worker(url, { type: 'module' });
      worker.onmessage = ({ data }) => {
        parent.postMessage(data, '*');
        worker.terminate();
        URL.revokeObjectURL(url);
      };
      worker.onerror = (event) => parent.postMessage({ error: event.message }, '*');
      worker.postMessage({ bytes: data.bytes, heif: true }, [data.bytes]);
    };
  </script>`;
  const controller = new AbortController();
  try {
    const loaded = new Promise<void>((resolve) =>
      frame.addEventListener("load", () => resolve(), { once: true }),
    );
    document.body.append(frame);
    await loaded;
    const decoded = new Promise<{ blob?: Blob; error?: string }>((resolve) => {
      window.addEventListener(
        "message",
        (event) => {
          if (event.source === frame.contentWindow) resolve(event.data);
        },
        { signal: controller.signal },
      );
    });
    frame.contentWindow!.postMessage(
      { bytes, workerUrl: new URL(workerUrl, location.href).href },
      "*",
      [bytes],
    );
    const result = await decoded;
    expect(result.error).toBeUndefined();
    expect(result.blob?.type).toBe("image/png");
    const bitmap = await createImageBitmap(result.blob!);
    expect([bitmap.width, bitmap.height]).toEqual([128, 128]);
    bitmap.close();
  } finally {
    controller.abort();
    frame.remove();
  }
});

function stripTiff(rowsPerStrip: number) {
  // libtiff's default 8 KB strips hold one row of a 4K RGB image, so strips track height.
  const rows = 2049;
  const pixels = 122 + rows * 8;
  const bytes = new ArrayBuffer(pixels + rows);
  const view = new DataView(bytes);
  view.setUint16(0, 0x4949);
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  const tags = [
    [256, 3, 1, 1],
    [257, 3, 1, rows],
    [258, 3, 1, 8],
    [259, 3, 1, 1],
    [262, 3, 1, 1],
    [273, 4, rows, 122],
    [277, 3, 1, 1],
    [278, 3, 1, 1],
    [279, 4, rows, 122 + rows * 4],
  ];
  view.setUint16(8, tags.length, true);
  tags.forEach(([tag, type, count, value], index) => {
    const entry = 10 + index * 12;
    view.setUint16(entry, tag!, true);
    view.setUint16(entry + 2, type!, true);
    view.setUint32(entry + 4, count!, true);
    if (type === 3) view.setUint16(entry + 8, value!, true);
    else view.setUint32(entry + 8, value!, true);
  });
  for (let row = 0; row < rows; row++) {
    view.setUint32(122 + row * 4, pixels + row, true);
    view.setUint32(122 + (rows + row) * 4, 1, true);
  }
  view.setUint16(10 + 7 * 12 + 8, rowsPerStrip, true);
  return { bytes, rows };
}

it("decodes a TIFF with one strip per row and rejects strips beyond its rows", async () => {
  for (const [rowsPerStrip, expected] of [
    [1, null],
    [2, "Unsupported TIFF strip layout."],
  ] as const) {
    const { bytes, rows } = stripTiff(rowsPerStrip);
    const src = URL.createObjectURL(new Blob([bytes]));
    try {
      const decoded = decodeImagePreview(src, false, new AbortController().signal);
      if (expected) await expect(decoded).rejects.toThrow(expected);
      else {
        const bitmap = await createImageBitmap(await decoded);
        expect([bitmap.width, bitmap.height]).toEqual([1, rows]);
        bitmap.close();
      }
    } finally {
      URL.revokeObjectURL(src);
    }
  }
});

it("reports a decode failure in the language on screen when the worker replies", async () => {
  await setLocale("en");
  await using _english = { [Symbol.asyncDispose]: () => setLocale("en") };
  const src = URL.createObjectURL(new Blob([stripTiff(2).bytes]));
  using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
  const read = window.fetch.bind(window);
  using _fetch = vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    await setLocale("de");
    return read(input, init);
  });

  await expect(decodeImagePreview(src, false, new AbortController().signal)).rejects.toThrow(
    "Nicht unterstütztes TIFF-Streifenlayout.",
  );
});

it("decodes a TIFF with a large ICC profile and still caps aliased metadata", async () => {
  // LUT-based ICC profiles often exceed 512 KiB; aliases of one profile retain one copy each.
  const profile = 550 * 1024;
  for (const [type, copies, expected] of [
    [7, 1, null],
    [7, 15, "This TIFF has too much or truncated metadata."],
    [2, 1, "This TIFF has too much or truncated metadata."],
  ] as const) {
    const tags = [
      [256, 3, 1, 1],
      [257, 3, 1, 1],
      [258, 3, 1, 8],
      [259, 3, 1, 1],
      [262, 3, 1, 1],
      [273, 4, 1, 0],
      [277, 3, 1, 1],
      [278, 3, 1, 1],
      [279, 4, 1, 1],
      ...Array.from({ length: copies }, (_, copy) => [34675 + copy, type, profile, 0]),
    ];
    const data = 14 + tags.length * 12;
    tags[5]![3] = data;
    for (const tag of tags.slice(9)) tag[3] = data + 1;
    const bytes = new ArrayBuffer(data + 1 + profile);
    const view = new DataView(bytes);
    view.setUint16(0, 0x4949);
    view.setUint16(2, 42, true);
    view.setUint32(4, 8, true);
    view.setUint16(8, tags.length, true);
    tags.forEach(([tag, type, count, value], index) => {
      const entry = 10 + index * 12;
      view.setUint16(entry, tag!, true);
      view.setUint16(entry + 2, type!, true);
      view.setUint32(entry + 4, count!, true);
      if (type === 3) view.setUint16(entry + 8, value!, true);
      else view.setUint32(entry + 8, value!, true);
    });
    const src = URL.createObjectURL(new Blob([bytes]));
    try {
      const decoded = decodeImagePreview(src, false, new AbortController().signal);
      if (expected) await expect(decoded).rejects.toThrow(expected);
      else {
        const bitmap = await createImageBitmap(await decoded);
        expect([bitmap.width, bitmap.height]).toEqual([1, 1]);
        bitmap.close();
      }
    } finally {
      URL.revokeObjectURL(src);
    }
  }
});

it("keeps channel order and alpha when decoding an 8-bit RGBA TIFF", async () => {
  const samples = [10, 20, 30, 255, 200, 100, 50, 0];
  const tags = [
    [256, 3, 1, 2],
    [257, 3, 1, 1],
    [258, 3, 1, 8],
    [259, 3, 1, 1],
    [262, 3, 1, 2],
    [273, 4, 1, 0],
    [277, 3, 1, 4],
    [278, 3, 1, 1],
    [279, 4, 1, samples.length],
    [338, 3, 1, 2],
  ];
  const data = 14 + tags.length * 12;
  tags[5]![3] = data;
  const bytes = new ArrayBuffer(data + samples.length);
  const view = new DataView(bytes);
  view.setUint16(0, 0x4949);
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, tags.length, true);
  tags.forEach(([tag, type, count, value], index) => {
    const entry = 10 + index * 12;
    view.setUint16(entry, tag!, true);
    view.setUint16(entry + 2, type!, true);
    view.setUint32(entry + 4, count!, true);
    if (type === 3) view.setUint16(entry + 8, value!, true);
    else view.setUint32(entry + 8, value!, true);
  });
  new Uint8Array(bytes, data).set(samples);
  const src = URL.createObjectURL(new Blob([bytes]));
  using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };

  const bitmap = await createImageBitmap(
    await decodeImagePreview(src, false, new AbortController().signal),
  );
  const context = new OffscreenCanvas(2, 1).getContext("2d")!;
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const pixels = context.getImageData(0, 0, 2, 1).data;
  expect(Array.from(pixels.subarray(0, 4))).toEqual([10, 20, 30, 255]);
  expect(pixels[7]).toBe(0);
});

function paletteTiff(colors: ReadonlyArray<readonly [number, number, number]>) {
  const entries = 256;
  const width = colors.length;
  const cmap = new Uint16Array(entries * 3);
  colors.forEach(([r, g, b], index) => {
    cmap[index] = r;
    cmap[entries + index] = g;
    cmap[entries * 2 + index] = b;
  });
  const tags = [
    [256, 3, 1, width],
    [257, 3, 1, 1],
    [258, 3, 1, 8],
    [259, 3, 1, 1],
    [262, 3, 1, 3],
    [273, 4, 1, 0],
    [277, 3, 1, 1],
    [278, 3, 1, 1],
    [279, 4, 1, width],
    [320, 3, cmap.length, 0],
  ];
  const dataOffset = 14 + tags.length * 12;
  const cmapOffset = dataOffset + width;
  tags[5]![3] = dataOffset;
  tags[9]![3] = cmapOffset;
  const bytes = new ArrayBuffer(cmapOffset + cmap.byteLength);
  const view = new DataView(bytes);
  view.setUint16(0, 0x4949);
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, tags.length, true);
  tags.forEach(([tag, type, count, value], index) => {
    const entry = 10 + index * 12;
    view.setUint16(entry, tag!, true);
    view.setUint16(entry + 2, type!, true);
    view.setUint32(entry + 4, count!, true);
    if (type === 3 && count === 1) view.setUint16(entry + 8, value!, true);
    else view.setUint32(entry + 8, value!, true);
  });
  const indices = new Uint8Array(bytes, dataOffset, width);
  for (let i = 0; i < width; i++) indices[i] = i;
  cmap.forEach((value, index) => view.setUint16(cmapOffset + index * 2, value, true));
  return bytes;
}

it("matches libtiff color scaling for 8-bit and 16-bit palette TIFFs", async () => {
  const swatches: ReadonlyArray<readonly [number, number, number]> = [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
    [200, 100, 50],
  ];
  const cases = [
    {
      name: "8-bit colormap",
      colors: swatches,
      expected: swatches.flatMap(([r, g, b]) => [r, g, b, 255]),
    },
    {
      name: "16-bit shifted colormap",
      colors: swatches.map(([r, g, b]) => [r << 8, g << 8, b << 8] as const),
      expected: swatches.flatMap(([r, g, b]) => [r, g, b, 255]),
    },
    {
      name: "16-bit multiplied colormap",
      colors: swatches.map(([r, g, b]) => [r * 257, g * 257, b * 257] as const),
      expected: swatches.flatMap(([r, g, b]) => [r, g, b, 255]),
    },
    {
      name: "16-bit boundary at 256",
      colors: [
        [255, 0, 0],
        [256, 0, 0],
      ] as const,
      expected: [0, 0, 0, 255, 1, 0, 0, 255],
    },
  ];
  for (const testCase of cases) {
    const src = URL.createObjectURL(new Blob([paletteTiff(testCase.colors)]));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const bitmap = await createImageBitmap(
      await decodeImagePreview(src, false, new AbortController().signal),
    );
    const context = new OffscreenCanvas(testCase.colors.length, 1).getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const pixels = Array.from(context.getImageData(0, 0, testCase.colors.length, 1).data);
    expect(pixels, testCase.name).toEqual(testCase.expected);
  }
});

function buildTiff(
  width: number,
  type: number,
  components: number,
  samples: Uint8Array | Uint16Array,
  bitsPerSample = 8,
  alpha = false,
  colorMap?: Uint16Array,
) {
  const tags: [number, number, number, number][] = [
    [256, 3, 1, width],
    [257, 3, 1, 1],
    [258, 3, 1, bitsPerSample],
    [259, 3, 1, 1],
    [262, 3, 1, type],
    [273, 4, 1, 0],
    [277, 3, 1, components],
    [278, 3, 1, 1],
    [279, 4, 1, samples.byteLength],
  ];
  if (colorMap) tags.push([320, 3, colorMap.length, 0]);
  if (alpha) tags.push([338, 3, 1, 2]);
  const dataOffset = 14 + tags.length * 12;
  tags[5]![3] = dataOffset;
  const cmapOffset = dataOffset + samples.byteLength;
  const cmapTag = tags.find(([tag]) => tag === 320);
  if (cmapTag && colorMap) cmapTag[3] = cmapOffset;
  const bytes = new ArrayBuffer(cmapOffset + (colorMap ? colorMap.byteLength : 0));
  const view = new DataView(bytes);
  view.setUint16(0, 0x4949);
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, tags.length, true);
  tags.forEach(([tag, kind, count, value], index) => {
    const entry = 10 + index * 12;
    view.setUint16(entry, tag, true);
    view.setUint16(entry + 2, kind, true);
    view.setUint32(entry + 4, count, true);
    if (kind === 3 && count === 1) view.setUint16(entry + 8, value, true);
    else view.setUint32(entry + 8, value, true);
  });
  if (samples instanceof Uint16Array)
    samples.forEach((v, i) => view.setUint16(dataOffset + i * 2, v, true));
  else new Uint8Array(bytes, dataOffset).set(samples);
  colorMap?.forEach((v, i) => view.setUint16(cmapOffset + i * 2, v, true));
  return bytes;
}

it("preserves exact pixels for 8-bit RGB, grayscale, and fallback TIFF layouts", async () => {
  const palette8 = new Uint16Array(256 * 3);
  palette8[0] = 255;
  palette8[256 + 1] = 255;
  const palette16 = new Uint16Array(65536 * 3);
  palette16[1] = 200 << 8;
  palette16[65536 + 1] = 100 << 8;
  palette16[65536 * 2 + 1] = 50 << 8;
  const cases = [
    [
      "8-bit RGB odd width",
      buildTiff(3, 2, 3, new Uint8Array([10, 20, 30, 200, 100, 50, 0, 128, 255])),
      [10, 20, 30, 255, 200, 100, 50, 255, 0, 128, 255, 255],
    ],
    [
      "8-bit BlackIsZero grayscale",
      buildTiff(3, 1, 1, new Uint8Array([0, 127, 255])),
      [0, 0, 0, 255, 127, 127, 127, 255, 255, 255, 255, 255],
    ],
    [
      "8-bit WhiteIsZero grayscale",
      buildTiff(3, 0, 1, new Uint8Array([0, 127, 255])),
      [255, 255, 255, 255, 128, 128, 128, 255, 0, 0, 0, 255],
    ],
    [
      "8-bit WhiteIsZero grayscale with alpha fallback",
      buildTiff(2, 0, 2, new Uint8Array([0, 255, 255, 0]), 8, true),
      [255, 255, 255, 255, 0, 0, 0, 0],
    ],
    [
      "8-bit palette with alpha fallback",
      buildTiff(2, 3, 2, new Uint8Array([0, 255, 1, 0]), 8, true, palette8),
      [255, 0, 0, 255, 0, 0, 0, 0],
    ],
    [
      "16-bit palette fallback",
      buildTiff(1, 3, 1, new Uint16Array([1]), 16, false, palette16),
      [200, 100, 50, 255],
    ],
  ] as const;
  for (const [name, tiff, expected] of cases) {
    const width = expected.length / 4;
    const src = URL.createObjectURL(new Blob([tiff]));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const bitmap = await createImageBitmap(
      await decodeImagePreview(src, false, new AbortController().signal),
    );
    const context = new OffscreenCanvas(width, 1).getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    expect(Array.from(context.getImageData(0, 0, width, 1).data), name).toEqual([...expected]);
  }
});
