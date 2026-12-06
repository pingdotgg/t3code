import * as NodeZlib from "node:zlib";

const MAX_THUMBNAIL_SIDE = 1024;

export interface BlendThumbnail {
  readonly width: number;
  readonly height: number;
  /** Rows top to bottom, 4 bytes per pixel. */
  readonly rgba: Uint8Array;
}

interface Layout {
  readonly headerBytes: number;
  readonly bheadBytes: number;
  readonly littleEndian: boolean;
  /** Offsets inside a block header. */
  readonly lengthAt: number;
  readonly lengthIs64: boolean;
}

/**
 * Blender 5 writes `BLENDER17-01v0502`: a 17-byte header and 32-byte block headers. Older files
 * write `BLENDER_v402` or `BLENDER-v402`: 4- or 8-byte pointers and 20- or 24-byte block headers.
 */
function layout(bytes: Uint8Array): Layout | null {
  const text = new TextDecoder("latin1").decode(bytes.subarray(0, 17));
  if (!text.startsWith("BLENDER")) return null;
  if (/^BLENDER17-01v\d{4}$/.test(text)) {
    return { headerBytes: 17, bheadBytes: 32, littleEndian: true, lengthAt: 16, lengthIs64: true };
  }
  const legacy = /^BLENDER([_-])([vV])\d{3}/.exec(text);
  if (!legacy) return null;
  const pointerBytes = legacy[1] === "_" ? 4 : 8;
  return {
    headerBytes: 12,
    bheadBytes: 16 + pointerBytes,
    littleEndian: legacy[2] === "v",
    lengthAt: 4,
    lengthIs64: false,
  };
}

/** Reads the `TEST` thumbnail block from the start of an uncompressed `.blend`. */
export function parseBlendThumbnail(bytes: Uint8Array): BlendThumbnail | null {
  const format = layout(bytes);
  if (format === null) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = format.headerBytes;
  while (offset + format.bheadBytes <= bytes.byteLength) {
    const code = new TextDecoder("latin1").decode(bytes.subarray(offset, offset + 4));
    const length = format.lengthIs64
      ? Number(view.getBigUint64(offset + format.lengthAt, format.littleEndian))
      : view.getInt32(offset + format.lengthAt, format.littleEndian);
    const data = offset + format.bheadBytes;
    if (code === "TEST") {
      if (length < 8 || data + 8 > bytes.byteLength) return null;
      const width = view.getInt32(data, format.littleEndian);
      const height = view.getInt32(data + 4, format.littleEndian);
      if (width < 1 || height < 1 || width > MAX_THUMBNAIL_SIDE || height > MAX_THUMBNAIL_SIDE) {
        return null;
      }
      const pixels = width * height * 4;
      if (length < 8 + pixels || data + 8 + pixels > bytes.byteLength) return null;
      const source = bytes.subarray(data + 8, data + 8 + pixels);
      // Blender stores rows bottom to top.
      const rgba = new Uint8Array(pixels);
      const row = width * 4;
      for (let y = 0; y < height; y += 1) {
        rgba.set(source.subarray((height - 1 - y) * row, (height - y) * row), y * row);
      }
      return { width, height, rgba };
    }
    // The thumbnail comes before scene data; reaching it means the file saved none.
    if (code === "GLOB" || code === "ENDB" || code === "DNA1" || length < 0) return null;
    offset = data + length;
  }
  return null;
}

/** How much of the file to read: the thumbnail block follows a few small blocks. */
export const BLEND_PREFIX_BYTES = 1024 * 1024;

/**
 * The start of a `.blend`, decompressed when Blender saved it with zstd or gzip. Blender's zstd
 * files are a series of frames that end on block boundaries, so the first holds the thumbnail.
 */
export function decodeBlendPrefix(raw: Uint8Array): Uint8Array | null {
  try {
    if (
      raw.length >= 4 &&
      Buffer.from(raw.buffer, raw.byteOffset, 4).readUInt32LE(0) === 0xfd2fb528
    ) {
      return new Uint8Array(NodeZlib.zstdDecompressSync(raw));
    }
    if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
      return new Uint8Array(
        NodeZlib.gunzipSync(raw, { finishFlush: NodeZlib.constants.Z_SYNC_FLUSH }),
      );
    }
    return raw;
  } catch {
    return null;
  }
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(NodeZlib.crc32(body) >>> 0, body.length + 4);
  return out;
}

/** An RGBA PNG of the thumbnail. */
export function encodeThumbnailPng(thumbnail: BlendThumbnail): Uint8Array {
  const { width, height, rgba } = thumbnail;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const row = width * 4;
  const raw = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; y += 1) {
    Buffer.from(rgba.buffer, rgba.byteOffset + y * row, row).copy(raw, y * (row + 1) + 1);
  }
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", NodeZlib.deflateSync(raw)),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}
