import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeZlib from "node:zlib";

export interface ViewportBitmap {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
  readonly sample: Uint8Array;
}

// Electron supplies the display profile only in an encoded image. A one-pixel crop
// carries the same PNG color chunks as the full frame, including a wide-gamut ICC.
function encode({ width, height, pixels, sample }: ViewportBitmap): string | undefined {
  const template = Buffer.from(sample);
  if (
    template.toString("ascii", 12, 16) !== "IHDR" ||
    template[24] !== 8 ||
    template[25] !== 2 ||
    template[28] !== 0 ||
    template.toString("ascii", template.length - 8, template.length - 4) !== "IEND"
  )
    return;
  let start = 33;
  while (
    start + 12 <= template.length &&
    template.toString("ascii", start + 4, start + 8) !== "IDAT"
  ) {
    start += 12 + template.readUInt32BE(start);
  }
  if (start + 12 > template.length || pixels.length !== width * height * 4) return;
  const header = template.subarray(0, start);
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header.writeUInt32BE(NodeZlib.crc32(header.subarray(12, 29)), 29);

  // Electron's bitmap is premultiplied BGRA. Use PNG's Sub filter while packing
  // opaque pixels as RGB. Leave transparency to Electron's color-managed compositor.
  const rows = Buffer.allocUnsafe((width * 3 + 1) * height);
  let source = 0;
  let next = 0;
  for (let y = 0; y < height; y++) {
    rows[next++] = 1;
    let red = 0;
    let green = 0;
    let blue = 0;
    for (let x = 0; x < width; x++) {
      if (pixels[source + 3] !== 255) return;
      rows[next++] = pixels[source + 2]! - red;
      rows[next++] = pixels[source + 1]! - green;
      rows[next++] = pixels[source]! - blue;
      red = pixels[source + 2]!;
      green = pixels[source + 1]!;
      blue = pixels[source]!;
      source += 4;
    }
  }
  const compressed = NodeZlib.deflateSync(rows, { level: 1, chunkSize: 1024 * 1024 });
  // Leave room for base64 and the CDP envelope in the relay's 64 MiB limit.
  // Let Chromium try its higher compression if the fast encoding would not fit.
  if (header.length + compressed.length + 24 > 48 * 1024 * 1024 - 1024) return;
  const image = Buffer.allocUnsafe(header.length + compressed.length + 24);
  header.copy(image);
  image.writeUInt32BE(compressed.length, start);
  image.write("IDAT", start + 4);
  compressed.copy(image, start + 8);
  const end = start + 8 + compressed.length;
  image.writeUInt32BE(NodeZlib.crc32(image.subarray(start + 4, end)), end);
  template.copy(image, end + 4, template.length - 12);
  return image.toString("base64");
}

NodeWorkerThreads.parentPort?.postMessage(encode(NodeWorkerThreads.workerData as ViewportBitmap));
