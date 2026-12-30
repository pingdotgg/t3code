import { Unzlib, Zlib } from "fflate";

// A phone decodes this on its JS thread, so the bound is lower than the web worker's.
const MAX_PIXELS = 16_000_000;
// A larger picture keeps every nth row and column: encoding all of it would freeze the app.
const MAX_OUTPUT_PIXELS = 4_000_000;
const TYPE_BYTES: Readonly<Record<number, number>> = { 1: 1, 3: 2, 4: 4 };
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const CRC_TABLE = /* @__PURE__ */ (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value;
  }
  return table;
})();

/**
 * For long work on a thread the interface shares: the returned function waits a turn when the
 * work has held the thread for a frame's worth of time.
 */
export function workBreaks() {
  let resumed = performance.now();
  return async () => {
    if (performance.now() - resumed <= 8) return;
    // oxlint-disable-next-line effecttsgo/global-timers -- Mobile clients call this outside an Effect runtime.
    await new Promise((resume) => setTimeout(resume, 0));
    resumed = performance.now();
  };
}

function check(condition: boolean): asserts condition {
  if (!condition) throw new Error("Unsupported or damaged TIFF.");
}

export const isTiff = (bytes: Uint8Array) =>
  bytes.length >= 8 &&
  ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 0x2a));

type Tag = (index: number) => number | undefined;

function readTags(file: Uint8Array, view: DataView, little: boolean) {
  const tags = new Map<number, Tag>();
  const start = view.getUint32(4, little);
  const count = view.getUint16(start, little);
  for (let entry = start + 2; entry < start + 2 + count * 12; entry += 12) {
    const size = TYPE_BYTES[view.getUint16(entry + 2, little)];
    if (size === undefined) continue;
    const length = view.getUint32(entry + 4, little);
    const at = length * size > 4 ? view.getUint32(entry + 8, little) : entry + 8;
    check(at + length * size <= file.length);
    tags.set(view.getUint16(entry, little), (index) => {
      if (index >= length) return undefined;
      const offset = at + index * size;
      if (size === 1) return view.getUint8(offset);
      return size === 2 ? view.getUint16(offset, little) : view.getUint32(offset, little);
    });
  }
  return tags;
}

function inflateLzw(input: Uint8Array, limit: number) {
  const output = new Uint8Array(limit);
  // Each code is a run already written to the output.
  const starts = new Uint32Array(4097);
  const lengths = new Uint32Array(4097);
  let written = 0;
  let bits = 9;
  let next = 258;
  let buffer = 0;
  let available = 0;
  for (const byte of input) {
    buffer = ((buffer << 8) | byte) & 0xffffff;
    available += 8;
    if (available < bits) continue;
    available -= bits;
    const code = (buffer >> available) & ((1 << bits) - 1);
    if (code === 257) break;
    if (code === 256) {
      bits = 9;
      next = 258;
      continue;
    }
    const start = written;
    if (code < 256) {
      output[written++] = code;
    } else {
      check(code < next);
      // The newest code ends with the byte written first here, so copy forwards one by one.
      const from = starts[code]!;
      const length = lengths[code]!;
      for (let index = 0; index < length && written < limit; index++)
        output[written++] = output[from + index]!;
    }
    if (written >= limit) break;
    // The next code is this run plus the first byte of the one after it.
    if (next < 4096) {
      starts[next] = start;
      lengths[next] = written - start + 1;
      next += 1;
      if (next === 1 << bits && bits < 12) bits += 1;
    }
  }
  // Short input would leave the rest of the strip as invented black pixels.
  check(written === limit);
  return output;
}

/** Inflates a strip that must hold exactly `limit` bytes, stopping soon after it holds more. */
function inflateStrip(input: Uint8Array, limit: number) {
  const output = new Uint8Array(limit);
  let written = 0;
  const inflate = new Unzlib((piece) => {
    check(written + piece.length <= limit);
    output.set(piece, written);
    written += piece.length;
  });
  // In small pieces: the inflater finishes each piece it is given, however much that expands to.
  for (let from = 0; from < input.length; from += 4096)
    inflate.push(input.subarray(from, from + 4096), from + 4096 >= input.length);
  check(written === limit);
  return output;
}

function pngChunk(type: string, body: Uint8Array) {
  const bytes = new Uint8Array(body.length + 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, body.length);
  for (let index = 0; index < 4; index++) bytes[4 + index] = type.charCodeAt(index);
  bytes.set(body, 8);
  let crc = 0xffffffff;
  for (let index = 4; index < body.length + 8; index++)
    crc = CRC_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  view.setUint32(body.length + 8, (crc ^ 0xffffffff) >>> 0);
  return bytes;
}

/**
 * The first picture of a TIFF as a PNG, for a client whose platform cannot decode TIFF. Rejects a
 * file it cannot read. Every allocation is bounded by the picture's checked dimensions, never by
 * a size the file claims. It runs on the caller's thread, so it lets other work in between strips
 * and while it encodes.
 */
export async function tiffToPng(file: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  check(isTiff(file));
  const view = new DataView(file.buffer, file.byteOffset, file.length);
  const little = file[0] === 0x49;
  const tags = readTags(file, view, little);
  const tag = (id: number, fallback: number, index = 0) => tags.get(id)?.(index) ?? fallback;

  const width = tag(256, 0);
  const height = tag(257, 0);
  check(width > 0 && height > 0 && width <= 16384 && height <= 16384);
  check(width * height <= MAX_PIXELS);
  const samples = tag(277, 1);
  const depth = tag(258, 1);
  const photometric = tag(262, 1);
  const compression = tag(259, 1);
  const predictor = tag(317, 1);
  const color = photometric === 2;
  const palette = photometric === 3;
  check(depth === 8 || depth === 16);
  check(photometric <= 3 && samples >= (color ? 3 : 1) && samples <= 4);
  for (let index = 1; index < samples; index++) check(tag(258, depth, index) === depth);
  check(tag(284, 1) === 1 && tag(274, 1) === 1 && tag(339, 1) === 1);
  check(!palette || (depth === 8 && tags.has(320)));
  check(predictor === 1 || predictor === 2);
  // The first extra sample is alpha only when the file says so (1 or 2), not when unspecified.
  const extra = color ? 3 : 1;
  const alpha = samples > extra && [1, 2].includes(tag(338, 0)) ? extra : -1;

  const tiled = tags.has(322);
  const blockWidth = tiled ? tag(322, 0) : width;
  const blockHeight = tiled ? tag(323, 0) : Math.min(tag(278, height), height);
  check(blockWidth > 0 && blockHeight > 0 && blockWidth * blockHeight <= MAX_PIXELS);
  const across = Math.ceil(width / blockWidth);
  const down = Math.ceil(height / blockHeight);
  check(across * down * blockWidth * blockHeight <= MAX_PIXELS * 2);

  const bytesPerSample = depth / 8;
  const pixelBytes = samples * bytesPerSample;
  const rowBytes = blockWidth * pixelBytes;
  const channels = alpha < 0 ? 3 : 4;
  const step = Math.ceil(Math.sqrt((width * height) / MAX_OUTPUT_PIXELS));
  const outputWidth = Math.ceil(width / step);
  const outputHeight = Math.ceil(height / step);
  // A PNG row starts with its filter type; 0 is none.
  const stride = 1 + outputWidth * channels;
  const output = new Uint8Array(stride * outputHeight);
  // Some writers fill 16-bit color maps with 8-bit values.
  let mapShift = 0;
  if (palette) for (let i = 0; i < 768; i++) if (tag(320, 0, i) > 255) mapShift = 8;
  const map = palette
    ? Uint8Array.from({ length: 768 }, (_, i) => tag(320, 0, i) >> mapShift)
    : null;

  const takeBreak = workBreaks();
  for (let block = 0; block < across * down; block++) {
    await takeBreak();
    const left = (block % across) * blockWidth;
    const top = Math.floor(block / across) * blockHeight;
    const rows = tiled ? blockHeight : Math.min(blockHeight, height - top);
    const limit = rows * rowBytes;
    const offset = tag(tiled ? 324 : 273, 0, block);
    const size = tag(tiled ? 325 : 279, 0, block);
    check(offset > 0 && size > 0 && offset + size <= file.length);
    const packed = file.subarray(offset, offset + size);
    let data: Uint8Array;
    if (compression === 1) data = packed.slice(0, limit);
    else if (compression === 5) data = inflateLzw(packed, limit);
    else {
      check(compression === 8 || compression === 32946);
      data = inflateStrip(packed, limit);
    }
    check(data.length === limit);

    if (predictor === 2) {
      const sample = new DataView(data.buffer, data.byteOffset, data.length);
      for (let row = 0; row < limit; row += rowBytes)
        for (let i = row + pixelBytes; i < row + rowBytes; i += bytesPerSample)
          if (depth === 8) data[i] = (data[i]! + data[i - pixelBytes]!) & 0xff;
          else
            sample.setUint16(
              i,
              (sample.getUint16(i, little) + sample.getUint16(i - pixelBytes, little)) & 0xffff,
              little,
            );
    }

    const visibleRows = Math.min(rows, height - top);
    const visibleColumns = Math.min(blockWidth, width - left);
    // 16-bit samples scale to 8 bits as libtiff does, by rounding.
    const sample =
      depth === 8
        ? (at: number) => data[at]!
        : (at: number) =>
            (((little ? (data[at + 1]! << 8) | data[at]! : (data[at]! << 8) | data[at + 1]!) +
              128) /
              257) |
            0;
    for (let row = (step - (top % step)) % step; row < visibleRows; row += step) {
      const to = ((top + row) / step) * stride + 1;
      for (let column = (step - (left % step)) % step; column < visibleColumns; column += step) {
        const from = row * rowBytes + column * pixelBytes;
        const at = to + ((left + column) / step) * channels;
        if (color) {
          output[at] = sample(from);
          output[at + 1] = sample(from + bytesPerSample);
          output[at + 2] = sample(from + 2 * bytesPerSample);
        } else if (map) {
          const index = data[from]!;
          output[at] = map[index]!;
          output[at + 1] = map[index + 256]!;
          output[at + 2] = map[index + 512]!;
        } else {
          const gray = photometric === 0 ? 255 - sample(from) : sample(from);
          output[at] = gray;
          output[at + 1] = gray;
          output[at + 2] = gray;
        }
        if (alpha >= 0) output[at + 3] = sample(from + alpha * bytesPerSample);
      }
    }
  }

  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, outputWidth);
  headerView.setUint32(4, outputHeight);
  header.set([8, alpha < 0 ? 2 : 6], 8);
  // Compressed a piece at a time, so the breaks continue through the encoding.
  const compressed: Uint8Array[] = [];
  const deflate = new Zlib({ level: 1 }, (piece) => compressed.push(piece));
  for (let from = 0; from < output.length; from += 1 << 18) {
    deflate.push(output.subarray(from, from + (1 << 18)), from + (1 << 18) >= output.length);
    await takeBreak();
  }
  const chunks = [
    Uint8Array.from(PNG_SIGNATURE),
    pngChunk("IHDR", header),
    ...compressed.map((piece) => pngChunk("IDAT", piece)),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const png = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    png.set(chunk, at);
    at += chunk.length;
  }
  return png;
}
