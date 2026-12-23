const WINDOW_BYTES = 64 * 1024;
const MAX_REQUESTS = 32;
/** The longest prefix the parsers read: an MP4 `hdlr` box up to its handler type. */
const PREFIX_BYTES = 20;

interface ContainerElement {
  readonly kind: "tracks" | "parent" | "video" | "other";
  readonly bodyOffset: number;
  readonly size: number;
}

function readMp4Box(view: DataView): ContainerElement {
  const type = String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + 4, 4));
  const size32 = view.getUint32(0);
  const bodyOffset = size32 === 1 ? 16 : 8;
  const size = size32 === 0 ? Infinity : size32 === 1 ? Number(view.getBigUint64(8)) : size32;
  const kind =
    type === "moov"
      ? "tracks"
      : type === "trak" || type === "mdia"
        ? "parent"
        : type === "hdlr" && view.getUint32(bodyOffset + 8) === 0x76696465 // "vide"
          ? "video"
          : "other";
  return { kind, bodyOffset, size };
}

function readMatroskaElement(view: DataView): ContainerElement {
  const idBytes = Math.clz32(view.getUint8(0)) - 23;
  const sizeBytes = Math.clz32(view.getUint8(idBytes)) - 23;
  const bodyOffset = idBytes + sizeBytes;
  let id = 0;
  for (let index = 0; index < idBytes; index++) id = id * 256 + view.getUint8(index);
  let bodySize = view.getUint8(idBytes) - 2 ** (8 - sizeBytes);
  for (let index = idBytes + 1; index < bodyOffset; index++) {
    bodySize = bodySize * 256 + view.getUint8(index);
  }
  // All size bits set means the writer did not know the size, as in live recordings.
  const size = bodySize >= 2 ** (7 * sizeBytes) - 1 ? Infinity : bodyOffset + bodySize;
  const kind =
    id === 0x1654ae6b // Tracks
      ? "tracks"
      : id === 0x18538067 || id === 0xae // Segment, TrackEntry
        ? "parent"
        : id === 0x83 && view.getUint8(bodyOffset) === 1 // TrackType: video
          ? "video"
          : "other";
  return { kind, bodyOffset, size };
}

/** Reads up to `length` bytes at `offset`, or null when the source cannot serve part of a file. */
export type ReadByteRange = (offset: number, length: number) => Promise<ArrayBuffer | null>;

/**
 * Whether an MP4, QuickTime, Matroska or WebM file declares a video track. Rejects when the
 * container is malformed or `readRange` does.
 */
export async function hasVideoTrack(readRange: ReadByteRange): Promise<boolean> {
  let windowStart = 0;
  let bytes = new ArrayBuffer(0);
  let requests = 0;
  let readElement: typeof readMp4Box | undefined;
  let offset = 0;
  let tracksEnd = Infinity;
  while (offset < tracksEnd) {
    if (offset + PREFIX_BYTES > windowStart + bytes.byteLength) {
      if (++requests > MAX_REQUESTS) return false;
      const next = await readRange(offset, WINDOW_BYTES);
      if (next === null) return false;
      bytes = next;
      windowStart = offset;
    }
    const view = new DataView(bytes, offset - windowStart);
    readElement ??= view.getUint32(0) === 0x1a45dfa3 ? readMatroskaElement : readMp4Box;
    const { kind, bodyOffset, size } = readElement(view);
    if (kind === "video") return true;
    if (size < bodyOffset) return false;
    if (kind === "tracks") tracksEnd = offset + size;
    // Entering a parent continues at its first child; its last child ends at its next sibling.
    offset += kind === "other" ? size : bodyOffset;
  }
  return false;
}
