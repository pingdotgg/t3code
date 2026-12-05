// @effect-diagnostics nodeBuiltinImport:off -- A plain worker thread; Electron's nativeImage is main-thread only.
// Shrinks oversized Linux captures off the Electron main thread. Formats this codec does not cover
// return undefined so the caller keeps using nativeImage.
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeZlib from "node:zlib";

export type LinuxCaptureResizeRequest = {
  readonly png: ArrayBuffer;
  readonly maxWidth: number;
  readonly maxHeight: number;
};

const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "latin1");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

/** Bytewise a + b (mod 256) on four packed bytes. */
function addBytes(a: number, b: number): number {
  return ((a & 0x7f7f7f7f) + (b & 0x7f7f7f7f)) ^ ((a ^ b) & 0x80808080);
}

/** Reverses one scanline's PNG filter in place; `prior` is the unfiltered row above (zeros for the first). */
function unfilterRow(
  kind: number | undefined,
  row: Uint8Array,
  prior: Uint8Array,
  row32: Uint32Array,
  prior32: Uint32Array,
  stride: number,
  channels: number,
): boolean {
  switch (kind) {
    case 0:
      return true;
    case 1:
      if (channels === 4) {
        for (let i = 1; i < row32.length; i++) row32[i] = addBytes(row32[i]!, row32[i - 1]!);
      } else {
        for (let i = channels; i < stride; i++) row[i] = row[i]! + row[i - channels]!;
      }
      return true;
    case 2:
      for (let i = 0; i < row32.length; i++) row32[i] = addBytes(row32[i]!, prior32[i]!);
      return true;
    case 3:
      for (let i = 0; i < channels; i++) row[i] = row[i]! + (prior[i]! >> 1);
      for (let i = channels; i < stride; i++) {
        row[i] = row[i]! + ((row[i - channels]! + prior[i]!) >> 1);
      }
      return true;
    case 4:
      for (let i = 0; i < channels; i++) row[i] = row[i]! + prior[i]!;
      for (let i = channels; i < stride; i++) {
        const a = row[i - channels]!;
        const b = prior[i]!;
        const c = prior[i - channels]!;
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        row[i] = row[i]! + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      return true;
    default:
      return false;
  }
}

/**
 * Area-average weights for one axis. Output pixel d covers source [d * ratio, (d + 1) * ratio).
 * Source pixel s gives share[s] of itself to output to[s] and the rest to to[s] + 1; ratio >= 1
 * means it never reaches further.
 */
function axisShares(source: number, target: number) {
  const ratio = source / target;
  const to = new Int32Array(source);
  const share = new Float64Array(source);
  const boundaryOf = (d: number) => (d === target - 1 ? source : (d + 1) * ratio);
  for (let s = 0, d = 0, boundary = boundaryOf(0); s < source; s++) {
    if (s >= boundary) boundary = boundaryOf(++d);
    to[s] = d;
    share[s] = Math.min(1, boundary - s);
  }
  return { to, share };
}

type AxisShares = ReturnType<typeof axisShares>;

/** Adds one source row, scaled by `weight`, to output-row totals as alpha-weighted RGB plus coverage. */
function addRow(
  pixels: Uint8Array,
  channels: number,
  columns: AxisShares,
  weight: number,
  totals: Float64Array,
): void {
  const { to, share } = columns;
  for (let s = 0, source = 0; s < to.length; s++, source += channels) {
    // Weight colour by alpha so transparent pixels do not darken edges.
    const alpha = (channels === 4 ? pixels[source + 3]! : 1) * weight;
    const r = pixels[source]! * alpha;
    const g = pixels[source + 1]! * alpha;
    const b = pixels[source + 2]! * alpha;
    const d = to[s]! * 4;
    const w = share[s]!;
    totals[d]! += r * w;
    totals[d + 1]! += g * w;
    totals[d + 2]! += b * w;
    totals[d + 3]! += alpha * w;
    if (w < 1) {
      const rest = 1 - w;
      totals[d + 4]! += r * rest;
      totals[d + 5]! += g * rest;
      totals[d + 6]! += b * rest;
      totals[d + 7]! += alpha * rest;
    }
  }
}

export function shrinkPng(png: Buffer, maxWidth: number, maxHeight: number): Buffer | undefined {
  if (!png.subarray(0, 8).equals(PNG_HEADER)) return undefined;
  let offset = 8;
  let header: Buffer | undefined;
  const data: Buffer[] = [];
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("latin1", offset + 4, offset + 8);
    const body = png.subarray(offset + 8, offset + 8 + length);
    if (body.length !== length) return undefined;
    if (type === "IHDR") header = body;
    else if (type === "IDAT") data.push(body);
    // Transparency keys and colour management are left to nativeImage.
    else if (type === "tRNS" || type === "iCCP" || type === "gAMA" || type === "cHRM") {
      return undefined;
    } else if (type === "IEND") break;
    offset += 12 + length;
  }
  if (!header || header.length !== 13 || data.length === 0) return undefined;
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const [bitDepth, colorType, compression, filter, interlace] = header.subarray(8);
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) return undefined;
  if (compression !== 0 || filter !== 0 || interlace !== 0 || !width || !height) return undefined;
  const scale = Math.min(maxWidth / width, maxHeight / height, 1);
  if (scale >= 1) return undefined;
  const outWidth = Math.max(1, Math.round(width * scale));
  const outHeight = Math.max(1, Math.round(height * scale));

  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const expected = height * (stride + 1);
  // One output chunk spares zlib a second copy of the decoded image.
  const pixels = NodeZlib.inflateSync(Buffer.concat(data), {
    chunkSize: Math.max(NodeZlib.constants.Z_MIN_CHUNK, expected),
    maxOutputLength: expected,
  });
  if (pixels.length !== expected) return undefined;

  const columns = axisShares(width, outWidth);
  const rows = axisShares(height, outHeight);
  const rowTotals = new Float64Array(outWidth * 4);
  const nextTotals = new Float64Array(outWidth * 4);
  const area = (width / outWidth) * (height / outHeight);
  const out = Buffer.alloc(outHeight * (outWidth * channels + 1));
  // Rows are unfiltered into word-aligned buffers so Up and RGBA Sub can add four bytes at once.
  const padded = (stride + 3) & ~3;
  let row = new Uint8Array(padded);
  let prior = new Uint8Array(padded);
  let row32 = new Uint32Array(row.buffer);
  let prior32 = new Uint32Array(prior.buffer);
  for (let y = 0; y < height; y++) {
    const line = y * (stride + 1);
    row.set(pixels.subarray(line + 1, line + 1 + stride));
    if (!unfilterRow(pixels[line], row, prior, row32, prior32, stride, channels)) return undefined;
    const w = rows.share[y]!;
    addRow(row, channels, columns, w, rowTotals);
    if (w < 1) addRow(row, channels, columns, 1 - w, nextTotals);
    [row, prior, row32, prior32] = [prior, row, prior32, row32];
    const outRow = rows.to[y]!;
    if (y + 1 < height && rows.to[y + 1] === outRow) continue;
    const rowStart = outRow * (outWidth * channels + 1);
    for (let x = 0; x < outWidth; x++) {
      const coverage = rowTotals[x * 4 + 3]!;
      const at = rowStart + 1 + x * channels;
      for (let c = 0; c < 3; c++) {
        out[at + c] = coverage > 0 ? Math.round(rowTotals[x * 4 + c]! / coverage) : 0;
      }
      if (channels === 4) out[at + 3] = Math.round(coverage / area);
    }
    rowTotals.set(nextTotals);
    nextTotals.fill(0);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(outWidth, 0);
  ihdr.writeUInt32BE(outHeight, 4);
  ihdr.set([8, colorType, 0, 0, 0], 8);
  return Buffer.concat([
    PNG_HEADER,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", NodeZlib.deflateSync(out)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

NodeWorkerThreads.parentPort?.once("message", (request: LinuxCaptureResizeRequest) => {
  const png = shrinkPng(Buffer.from(request.png), request.maxWidth, request.maxHeight);
  const result = png ? new Uint8Array(png).buffer : undefined;
  NodeWorkerThreads.parentPort?.postMessage(result, result ? [result] : []);
});
