// oxlint-disable unicorn/require-post-message-target-origin -- Worker thread messages have no target origin.
// Embedded as text, so it can only use Node's own modules. Every allocation is bounded by the
// picture's checked dimensions, never by a size the file claims.
const { parentPort, workerData } = require("node:worker_threads");
const NodeZlib = require("node:zlib");

const MAX_PIXELS = 32_000_000;
const TYPE_BYTES = { 1: 1, 3: 2, 4: 4 };

function check(condition) {
  if (!condition) throw new Error("Unsupported or damaged TIFF.");
}

function readTags(file, view, little) {
  const tags = new Map();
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

function inflateLzw(input, limit) {
  const output = Buffer.alloc(limit);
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
      if (written < limit) output[written] = code;
      written += 1;
    } else {
      check(code < next);
      // The newest code ends with the byte written first here, so copy forwards one by one.
      for (let index = 0; index < lengths[code] && written < limit; index++)
        output[written++] = output[starts[code] + index];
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
  return output;
}

function toPng(file) {
  const view = new DataView(file.buffer, file.byteOffset, file.length);
  const order = view.getUint16(0);
  const little = order === 0x4949;
  check((little || order === 0x4d4d) && view.getUint16(2, little) === 42);
  const tags = readTags(file, view, little);
  const tag = (id, fallback, index = 0) => tags.get(id)?.(index) ?? fallback;

  const width = tag(256, 0);
  const height = tag(257, 0);
  check(width > 0 && height > 0 && width <= 16384 && height <= 16384);
  check(width * height <= MAX_PIXELS);
  const samples = tag(277, 1);
  const depth = tag(258, 1);
  const photometric = tag(262, 1);
  const compression = tag(259, 1);
  const color = photometric === 2;
  const palette = photometric === 3;
  check(depth === 8 || depth === 16);
  check(photometric <= 3 && samples >= (color ? 3 : 1) && samples <= 4);
  check(tag(284, 1) === 1 && tag(274, 1) === 1 && tag(339, 1) === 1);
  check(!palette || (depth === 8 && tags.has(320)));
  const alpha = tags.has(338) && samples > (color ? 3 : 1) ? samples - 1 : -1;

  const tiled = tags.has(322);
  const blockWidth = tiled ? tag(322, 0) : width;
  const blockHeight = tiled ? tag(323, 0) : Math.min(tag(278, height), height);
  check(blockWidth > 0 && blockHeight > 0 && blockWidth * blockHeight <= MAX_PIXELS);
  const across = Math.ceil(width / blockWidth);
  const down = Math.ceil(height / blockHeight);
  check(across * down * blockWidth * blockHeight <= MAX_PIXELS * 2);

  const bytesPerSample = depth / 8;
  const high = little ? bytesPerSample - 1 : 0;
  const pixelBytes = samples * bytesPerSample;
  const rowBytes = blockWidth * pixelBytes;
  const channels = alpha < 0 ? 3 : 4;
  // A PNG row starts with its filter type; 0 is none.
  const stride = 1 + width * channels;
  const output = Buffer.alloc(stride * height);
  // Some writers fill 16-bit color maps with 8-bit values.
  let mapShift = 0;
  if (palette) for (let i = 0; i < 768; i++) if (tag(320, 0, i) > 255) mapShift = 8;
  const map = palette
    ? Uint8Array.from({ length: 768 }, (_, i) => tag(320, 0, i) >> mapShift)
    : null;

  for (let block = 0; block < across * down; block++) {
    const left = (block % across) * blockWidth;
    const top = Math.floor(block / across) * blockHeight;
    const rows = tiled ? blockHeight : Math.min(blockHeight, height - top);
    const limit = rows * rowBytes;
    const offset = tag(tiled ? 324 : 273, 0, block);
    const size = tag(tiled ? 325 : 279, 0, block);
    check(offset > 0 && size > 0 && offset + size <= file.length);
    const packed = file.subarray(offset, offset + size);
    let data;
    if (compression === 1) data = Buffer.from(packed.subarray(0, limit));
    else if (compression === 5) data = inflateLzw(packed, limit);
    else {
      check(compression === 8 || compression === 32946);
      data = NodeZlib.inflateSync(packed, { maxOutputLength: limit });
    }
    check(data.length === limit);

    if (tag(317, 1) === 2) {
      const read = little ? "readUInt16LE" : "readUInt16BE";
      const write = little ? "writeUInt16LE" : "writeUInt16BE";
      for (let row = 0; row < limit; row += rowBytes)
        for (let i = row + pixelBytes; i < row + rowBytes; i += bytesPerSample)
          if (depth === 8) data[i] += data[i - pixelBytes];
          else data[write]((data[read](i) + data[read](i - pixelBytes)) & 0xffff, i);
    } else check(tag(317, 1) === 1);

    const visibleRows = Math.min(rows, height - top);
    const visibleColumns = Math.min(blockWidth, width - left);
    for (let row = 0; row < visibleRows; row++) {
      let from = row * rowBytes + high;
      let to = (top + row) * stride + 1 + left * channels;
      for (let column = 0; column < visibleColumns; column++) {
        const first = data[from];
        if (color) {
          output[to] = first;
          output[to + 1] = data[from + bytesPerSample];
          output[to + 2] = data[from + 2 * bytesPerSample];
        } else if (map) {
          output[to] = map[first];
          output[to + 1] = map[first + 256];
          output[to + 2] = map[first + 512];
        } else output.fill(photometric === 0 ? 255 - first : first, to, to + 3);
        if (alpha >= 0) output[to + 3] = data[from + alpha * bytesPerSample];
        from += pixelBytes;
        to += channels;
      }
    }
  }

  const chunk = (type, body) => {
    const bytes = Buffer.alloc(body.length + 12);
    bytes.writeUInt32BE(body.length, 0);
    bytes.write(type, 4, "latin1");
    bytes.set(body, 8);
    bytes.writeUInt32BE(NodeZlib.crc32(bytes.subarray(4, body.length + 8)), body.length + 8);
    return bytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, alpha < 0 ? 2 : 6], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(output, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

parentPort.postMessage(toPng(Buffer.from(workerData)));
