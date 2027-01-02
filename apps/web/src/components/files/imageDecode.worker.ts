import { loadHeicDecoder } from "../../lib/heicDecoder";
import { PreviewError, previewFailure } from "./previewFailure";

const MAX_PIXELS = 32_000_000;
const GRAY8_LUT = (() => {
  const lut = new Uint32Array(256);
  const bytes = new Uint8Array(lut.buffer);
  for (let i = 0; i < 256; i++) {
    bytes[i * 4] = i;
    bytes[i * 4 + 1] = i;
    bytes[i * 4 + 2] = i;
    bytes[i * 4 + 3] = 255;
  }
  return lut;
})();

function validateTiffMetadata(bytes: ArrayBuffer) {
  const view = new DataView(bytes);
  if (bytes.byteLength < 8) throw new PreviewError({ code: "tiff-metadata-invalid" });
  const order = view.getUint16(0);
  const littleEndian = order === 0x4949;
  if (![0x4949, 0x4d4d].includes(order) || view.getUint16(2, littleEndian) !== 42)
    throw new PreviewError({ code: "tiff-metadata-invalid" });
  const visited = new Set<number>();
  let entries = 0;
  let allocation = 0;
  const inspect = (offset: number, depth: number) => {
    if (depth > 8 || visited.has(offset) || offset < 8 || offset + 2 > bytes.byteLength)
      throw new PreviewError({ code: "tiff-metadata-invalid" });
    visited.add(offset);
    const count = view.getUint16(offset, littleEndian);
    entries += count;
    if (entries > 2048 || offset + 2 + count * 12 + 4 > bytes.byteLength)
      throw new PreviewError({ code: "tiff-metadata-truncated" });
    for (let index = 0; index < count; index++) {
      const entry = offset + 2 + index * 12;
      const tag = view.getUint16(entry, littleEndian);
      const type = view.getUint16(entry + 2, littleEndian);
      const values = view.getUint32(entry + 4, littleEndian);
      const width = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4][type];
      if (!width) throw new PreviewError({ code: "tiff-metadata-type" });
      const length = values * width;
      const start = length > 4 ? view.getUint32(entry + 8, littleEndian) : entry + 8;
      // The decoder retains a separate value for every tag, including aliases:
      // JS strings or arrays for ASCII and rationals, typed arrays otherwise.
      allocation += 64 + values * ([2, 5, 10].includes(type) ? 16 : width);
      if (start + length > bytes.byteLength || allocation > 8 * 1024 * 1024)
        throw new PreviewError({ code: "tiff-metadata-truncated" });
      if (tag === 0x8769 || tag === 0x8825) {
        if ((type !== 4 && type !== 13) || values !== 1)
          throw new PreviewError({ code: "tiff-metadata-pointer" });
        inspect(view.getUint32(entry + 8, littleEndian), depth + 1);
      }
    }
  };
  inspect(view.getUint32(4, littleEndian), 0);
}

function dimensions(width: number, height: number) {
  if (!(width > 0 && height > 0) || width > 16384 || height > 16384 || width > MAX_PIXELS / height)
    throw new PreviewError({ code: "image-too-large" });
}

function validateHeif(bytes: ArrayBuffer) {
  const view = new DataView(bytes);
  let found = false;
  let count = 0;
  const boxes = (start: number, end: number, depth: number) => {
    if (depth > 4) return;
    let offset = start;
    while (offset + 8 <= end) {
      if (++count > 2048) throw new PreviewError({ code: "image-metadata-too-large" });
      let size = view.getUint32(offset);
      let header = 8;
      if (size === 1) {
        if (offset + 16 > end) throw new PreviewError({ code: "heif-metadata-invalid" });
        const large = view.getBigUint64(offset + 8);
        if (large > BigInt(bytes.byteLength))
          throw new PreviewError({ code: "heif-metadata-invalid" });
        size = Number(large);
        header = 16;
      } else if (size === 0) size = end - offset;
      if (size < header || offset + size > end)
        throw new PreviewError({ code: "heif-metadata-invalid" });
      const type = view.getUint32(offset + 4);
      if (type === 0x69737065) {
        if (size < header + 12) throw new PreviewError({ code: "heif-dimensions-invalid" });
        dimensions(view.getUint32(offset + header + 4), view.getUint32(offset + header + 8));
        found = true;
      } else if (type === 0x6d657461 || type === 0x69707270 || type === 0x6970636f)
        boxes(offset + header + (type === 0x6d657461 ? 4 : 0), offset + size, depth + 1);
      offset += size;
    }
  };
  boxes(0, bytes.byteLength, 0);
  if (!found) throw new PreviewError({ code: "heif-no-dimensions" });
}

function lzwCodeAt(bytes: Uint8Array, bit: number, bits: number) {
  let code = 0;
  for (const end = bit + bits; bit < end; bit++)
    code = (code << 1) | ((bytes[bit >> 3]! >> (7 - (bit & 7))) & 1);
  return code;
}

// Count LZW output without building strings before the decoder allocates its strip buffer.
function validateLzw(bytes: Uint8Array, limit: number, required: number) {
  const lengths = new Uint16Array(4096).fill(1, 0, 256);
  let bits = 9;
  let bit = 0;
  let next = 258;
  let previous = 0;
  let total = 0;
  while (bit + bits <= bytes.length * 8) {
    const code = lzwCodeAt(bytes, bit, bits);
    bit += bits;
    if (code === 257) return;
    if (code === 256) {
      bits = 9;
      next = 258;
      previous = 0;
      continue;
    }
    const length = code < next ? lengths[code]! : code === next && previous ? previous + 1 : 0;
    if (!length || (total += length) > limit)
      throw new PreviewError({ code: "tiff-strip-invalid-or-oversized" });
    if (previous) {
      if (next >= 4096) throw new PreviewError({ code: "tiff-lzw-invalid" });
      lengths[next++] = previous + 1;
      if (next === (1 << bits) - 1 && bits < 12) {
        // Some writers, such as Windows Photo Viewer, end a strip here without widening the end code.
        if (
          total >= required &&
          bytes.length * 8 - bit < bits + 8 &&
          lzwCodeAt(bytes, bit, bits) === 257
        )
          return;
        bits++;
      }
    }
    previous = length;
  }
  throw new PreviewError({ code: "tiff-strip-truncated" });
}

async function validateTiffStrips(bytes: ArrayBuffer, image: import("tiff").TiffIfd) {
  const offsets = image.tiled ? image.tileOffsets : image.stripOffsets;
  const counts = image.tiled ? image.tileByteCounts : image.stripByteCounts;
  const width = image.tiled ? image.tileWidth! : image.width;
  const height = image.tiled ? image.tileHeight! : Math.min(image.rowsPerStrip, image.height);
  dimensions(width, height);
  const limit = width * height * image.components * (image.bitsPerSample / 8);
  // A malformed RowsPerStrip can be fractional; counting at least one row per strip caps strips at the image height.
  const max = image.tiled ? 2048 : Math.ceil(image.height / Math.max(1, height));
  if (!offsets?.length || offsets.length > max || counts?.length !== offsets.length)
    throw new PreviewError({ code: "tiff-strip-layout" });
  let expanded = 0;
  for (let index = 0; index < offsets.length; index++) {
    const offset = offsets[index]!;
    const size = counts[index]!;
    if (offset < 0 || size < 1 || offset + size > bytes.byteLength)
      throw new PreviewError({ code: "tiff-strip-invalid" });
    const strip = new Uint8Array(bytes, offset, size);
    if (image.compression === 5) {
      // The last strip may hold fewer rows; tiles are always full.
      const left = image.tiled ? limit : (limit / height) * image.height - expanded;
      validateLzw(strip, limit, Math.min(limit, left));
    } else if (image.compression === 8 || image.compression === 32946) {
      const reader = new Blob([strip])
        .stream()
        .pipeThrough(new DecompressionStream("deflate"))
        .getReader();
      let length = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if ((length += value.length) > limit)
            throw new PreviewError({ code: "tiff-strip-oversized" });
        }
      } finally {
        await reader.cancel();
      }
    } else if (image.compression !== 1) throw new PreviewError({ code: "tiff-compression" });
    // Bound repeated strips and padding as well as the visible image dimensions.
    expanded += limit;
    if (expanded > 256 * 1024 * 1024) throw new PreviewError({ code: "tiff-data-too-large" });
  }
}

async function decode(bytes: ArrayBuffer, heif: boolean) {
  if (heif) {
    validateHeif(bytes);
    const { heicTo } = await loadHeicDecoder();
    const bitmap = await heicTo({ blob: new Blob([bytes]), type: "bitmap" });
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d");
      if (!context) throw new PreviewError({ code: "image-decoding-unavailable" });
      context.drawImage(bitmap, 0, 0);
      return await canvas.convertToBlob({ type: "image/png" });
    } finally {
      bitmap.close();
    }
  }
  const { decode: decodeTiff } = await import("tiff");
  validateTiffMetadata(bytes);
  const metadata = decodeTiff(bytes, { ignoreImageData: true, pages: [0] })[0];
  if (!metadata) throw new PreviewError({ code: "tiff-no-image" });
  dimensions(metadata.width, metadata.height);
  if (metadata.orientation && metadata.orientation !== 1)
    throw new PreviewError({ code: "tiff-orientation" });
  if (
    (metadata.tiled && metadata.components > 1) ||
    ![1, 2, 3, 4].includes(metadata.components) ||
    ![8, 16].includes(metadata.bitsPerSample) ||
    ![0, 1, 2, 3].includes(metadata.type)
  )
    throw new PreviewError({ code: "tiff-color-format" });
  await validateTiffStrips(bytes, metadata);
  const image = decodeTiff(bytes, { pages: [0] })[0]!;
  const { data, components } = image;
  const pixels = image.width * image.height;
  const rgba = new Uint8ClampedArray(pixels * 4);
  const scale = image.bitsPerSample === 16 ? 257 : 1;
  const palette = image.palette;
  // Match libtiff: keep 0-255 color maps unscaled and shift 16-bit maps right by 8.
  const paletteShift = palette?.every((color) => color.every((value) => value < 256)) ? 0 : 8;
  const alpha = image.alpha;
  const rgb = image.type === 2;
  // The tiff decoder inverts every WhiteIsZero sample, alpha included.
  const invertAlpha = alpha && image.type === 0;
  // 8-bit RGBA is already in canvas order; specialize the other common 8-bit non-alpha layouts.
  if (!palette && rgb && alpha && scale === 1 && components === 4 && data.length === rgba.length)
    rgba.set(data);
  else if (
    !palette &&
    rgb &&
    !alpha &&
    scale === 1 &&
    components === 3 &&
    data.length >= pixels * 3
  ) {
    for (let src = 0, dst = 0, end = pixels * 4; dst < end; src += 3, dst += 4) {
      rgba[dst] = data[src]!;
      rgba[dst + 1] = data[src + 1]!;
      rgba[dst + 2] = data[src + 2]!;
      rgba[dst + 3] = 255;
    }
  } else if (
    !palette &&
    !rgb &&
    !alpha &&
    scale === 1 &&
    components === 1 &&
    data.length >= pixels
  ) {
    const out32 = new Uint32Array(rgba.buffer);
    for (let pixel = 0; pixel < pixels; pixel++) out32[pixel] = GRAY8_LUT[data[pixel]!]!;
  } else if (palette && !alpha && scale === 1 && components === 1 && data.length >= pixels) {
    const lut = new Uint32Array(palette.length);
    const lutBytes = new Uint8ClampedArray(lut.buffer);
    for (let i = 0; i < palette.length; i++) {
      const color = palette[i]!;
      lutBytes[i * 4] = color[0]! >> paletteShift;
      lutBytes[i * 4 + 1] = color[1]! >> paletteShift;
      lutBytes[i * 4 + 2] = color[2]! >> paletteShift;
      lutBytes[i * 4 + 3] = 255;
    }
    const fallback = GRAY8_LUT[0]!;
    const out32 = new Uint32Array(rgba.buffer);
    for (let pixel = 0; pixel < pixels; pixel++) out32[pixel] = lut[data[pixel]!] ?? fallback;
  } else
    for (let pixel = 0; pixel < pixels; pixel++) {
      const index = pixel * components;
      if (palette) {
        const color = palette[data[index]!] ?? [0, 0, 0];
        for (let channel = 0; channel < 3; channel++)
          rgba[pixel * 4 + channel] = color[channel]! >> paletteShift;
      } else if (rgb) {
        for (let channel = 0; channel < 3; channel++)
          rgba[pixel * 4 + channel] = data[index + channel]! / scale;
      } else {
        const gray = data[index]! / scale;
        for (let channel = 0; channel < 3; channel++) rgba[pixel * 4 + channel] = gray;
      }
      const value = alpha ? data[index + components - 1]! / scale : 255;
      rgba[pixel * 4 + 3] = invertAlpha ? 255 - value : value;
    }
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  if (!context) throw new PreviewError({ code: "image-decoding-unavailable" });
  context.putImageData(new ImageData(rgba, image.width, image.height), 0, 0);
  return await canvas.convertToBlob({ type: "image/png" });
}

self.addEventListener("message", (event: MessageEvent<{ bytes: ArrayBuffer; heif: boolean }>) => {
  void decode(event.data.bytes, event.data.heif).then(
    (blob) => self.postMessage({ blob }, { transfer: [] }),
    (cause: unknown) =>
      self.postMessage({ failure: previewFailure(cause, "image-decode-failed") }, { transfer: [] }),
  );
});
