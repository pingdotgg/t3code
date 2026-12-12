import type { ArchiveEntry } from "./binaryPreviewProtocol";
import { isPreviewError, PreviewError } from "./previewFailure";

/**
 * Lists an Apple disk image (UDIF .dmg) holding an HFS+ volume by reading only the trailer, the
 * block map and the volume's catalog. DMGs run to gigabytes, so nothing reads the whole file.
 */

export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
}

const SECTOR = 512;
/** Compressed bytes one preview may download; a listing needs the catalog, not the payload. */
const DISK_IMAGE_MAX_FETCH_BYTES = 128 * 1024 * 1024;
const MAX_CHUNK_BYTES = 64 * 1024 * 1024;
const MAX_CATALOG_BYTES = 128 * 1024 * 1024;
const MAX_PLIST_BYTES = 16 * 1024 * 1024;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const CACHE_BYTES = 96 * 1024 * 1024;
const MAX_OVERFLOW_EXTENTS = 100_000;
const MAX_PATH_LENGTH = 4096;
const DISK_IMAGE_MAX_ENTRIES = 100_000;

const damaged = () => new PreviewError({ code: "disk-image-damaged" });
const combineSignals = (first?: AbortSignal, second?: AbortSignal) =>
  first && second ? AbortSignal.any([first, second]) : (first ?? second);

/** Reads a response body, cancelling it once it passes `limit` bytes. */
async function readBody(
  response: Response,
  limit: number,
  tooLarge: () => PreviewError,
  signal?: AbortSignal,
  onChunk?: (bytes: number) => void,
) {
  signal?.throwIfAborted();
  const reader = response.body?.getReader();
  if (!reader) throw new PreviewError({ code: "file-unavailable" });
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const abort = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.length;
      onChunk?.(value.length);
      if (size > limit) throw tooLarge();
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    await reader.cancel().catch(() => undefined);
  }
  signal?.throwIfAborted();
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/** Reads ranges over HTTP. A server that ignores Range gets one bounded full download instead. */
export async function httpByteSource(
  src: string,
  fullDownloadLimit: number,
  signal?: AbortSignal,
): Promise<ByteSource> {
  let fetched = 0;
  const get = async (range: string, requestSignal?: AbortSignal) => {
    requestSignal?.throwIfAborted();
    const response = await fetch(src, {
      headers: { Range: range },
      cache: "no-store",
      signal: requestSignal ?? null,
    });
    if (response.status === 413) throw new PreviewError({ code: "document-too-large" });
    if (!response.ok) throw new PreviewError({ code: "document-unavailable" });
    return response;
  };
  const probe = await get("bytes=-512", signal);
  if (probe.status === 206) {
    const size = Number(probe.headers.get("content-range")?.split("/")[1]);
    if (!Number.isSafeInteger(size) || size < SECTOR) throw damaged();
    const tail = await readBody(probe, SECTOR, damaged, signal);
    return {
      size,
      async read(offset, length, readSignal) {
        const requestSignal = combineSignals(signal, readSignal);
        requestSignal?.throwIfAborted();
        if (offset < 0 || length < 0 || offset + length > size) throw damaged();
        if (length === 0) return new Uint8Array(0);
        if (offset === size - tail.length && length <= tail.length) return tail.slice(0, length);
        if (fetched + length > DISK_IMAGE_MAX_FETCH_BYTES)
          throw new PreviewError({ code: "disk-image-too-large" });
        fetched += length;
        let received = 0;
        try {
          const response = await get(`bytes=${offset}-${offset + length - 1}`, requestSignal);
          const failed = () => new PreviewError({ code: "file-load-failed" });
          if (response.status !== 206) {
            await response.body?.cancel();
            throw failed();
          }
          const bytes = await readBody(response, length, failed, requestSignal, (count) => {
            received += count;
          });
          if (bytes.length !== length) throw failed();
          return bytes;
        } catch (cause) {
          fetched -= Math.max(0, length - received);
          throw cause;
        }
      },
    };
  }
  // Blob URLs and servers without ranges answer 200 with the whole body.
  const sizeBytes = Number(probe.headers.get("content-length"));
  if (sizeBytes > fullDownloadLimit) {
    await probe.body?.cancel();
    throw new PreviewError({ code: "document-too-large", sizeBytes });
  }
  return bytesSource(
    await readBody(
      probe,
      fullDownloadLimit,
      () => new PreviewError({ code: "document-too-large" }),
      signal,
    ),
    signal,
  );
}

export function bytesSource(bytes: Uint8Array<ArrayBuffer>, signal?: AbortSignal): ByteSource {
  return {
    size: bytes.length,
    read: async (offset, length, readSignal) => {
      combineSignals(signal, readSignal)?.throwIfAborted();
      if (offset < 0 || length < 0 || offset + length > bytes.length) throw damaged();
      return bytes.slice(offset, offset + length);
    },
  };
}

const u64 = (view: DataView, at: number) => {
  const value = view.getBigUint64(at);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw damaged();
  return Number(value);
};
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
const ascii = (bytes: Uint8Array, at: number, length: number) =>
  String.fromCharCode(...bytes.subarray(at, at + length));

// UDIF block chunk types.
const CHUNK_ZERO = 0x00000000;
const CHUNK_RAW = 0x00000001;
const CHUNK_IGNORE = 0x00000002;
const CHUNK_ADC = 0x80000004;
const CHUNK_ZLIB = 0x80000005;
const CHUNK_COMMENT = 0x7ffffffe;
const CHUNK_END = 0xffffffff;

interface Chunk {
  readonly type: number;
  readonly start: number;
  readonly length: number;
  readonly compressedOffset: number;
  readonly compressedLength: number;
}

interface Partition {
  readonly name: string;
  readonly chunks: readonly Chunk[];
}

/** Apple Data Compression, the LZ77 variant of old UDCO images. */
function decompressAdc(input: Uint8Array, outputLength: number) {
  const output = new Uint8Array(outputLength);
  let read = 0;
  let written = 0;
  while (read < input.length && written < outputLength) {
    const byte = input[read]!;
    let length: number;
    let distance: number;
    if (byte & 0x80) {
      length = (byte & 0x7f) + 1;
      if (read + 1 + length > input.length || written + length > outputLength) throw damaged();
      output.set(input.subarray(read + 1, read + 1 + length), written);
      read += length + 1;
      written += length;
      continue;
    }
    if (byte & 0x40) {
      if (read + 2 >= input.length) throw damaged();
      length = (byte & 0x3f) + 4;
      distance = ((input[read + 1]! << 8) | input[read + 2]!) + 1;
      read += 3;
    } else {
      if (read + 1 >= input.length) throw damaged();
      length = ((byte & 0x3c) >> 2) + 3;
      distance = (((byte & 0x03) << 8) | input[read + 1]!) + 1;
      read += 2;
    }
    if (distance > written || written + length > outputLength) throw damaged();
    // Matches may overlap their own output, so copy byte by byte.
    for (let index = 0; index < length; index++)
      output[written + index] = output[written - distance + index]!;
    written += length;
  }
  if (written !== outputLength) throw damaged();
  return output;
}

async function inflate(input: Uint8Array<ArrayBuffer>, outputLength: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const reader = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(input);
      controller.close();
    },
  })
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();
  const output = new Uint8Array(outputLength);
  let written = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (written + value.length > outputLength) throw damaged();
      output.set(value, written);
      written += value.length;
    }
  } catch (cause) {
    if (signal?.aborted) throw cause;
    throw isPreviewError(cause) ? cause : damaged();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (written !== outputLength) throw damaged();
  return output;
}

function parseBlockTable(name: string, table: Uint8Array, dataForkOffset: number): Partition {
  const view = viewOf(table);
  if (table.length < 204 || ascii(table, 0, 4) !== "mish") throw damaged();
  const dataOffset = u64(view, 24);
  const count = view.getUint32(200);
  if (204 + count * 40 > table.length) throw damaged();
  const chunks: Chunk[] = [];
  for (let index = 0; index < count; index++) {
    const at = 204 + index * 40;
    const type = view.getUint32(at);
    if (type === CHUNK_COMMENT) continue;
    if (type === CHUNK_END) break;
    const length = u64(view, at + 16) * SECTOR;
    if (length === 0) continue;
    // Zero and free runs are never materialized, so only stored chunks need a size bound.
    if (length > MAX_CHUNK_BYTES && type !== CHUNK_ZERO && type !== CHUNK_IGNORE) throw damaged();
    chunks.push({
      type,
      start: u64(view, at + 8) * SECTOR,
      length,
      compressedOffset: dataForkOffset + dataOffset + u64(view, at + 24),
      compressedLength: u64(view, at + 32),
    });
  }
  chunks.sort((a, b) => a.start - b.start);
  // Overlapping chunks would let one small read decompress the same range many times over.
  for (let index = 1; index < chunks.length; index++)
    if (chunks[index]!.start < chunks[index - 1]!.start + chunks[index - 1]!.length)
      throw damaged();
  return { name, chunks };
}

const PLIST_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
const unescapeXml = (text: string) =>
  text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (_, entity: string) =>
    entity[0] === "#"
      ? String.fromCodePoint(
          entity[1]?.toLowerCase() === "x"
            ? Number.parseInt(entity.slice(2), 16)
            : Number(entity.slice(1)),
        )
      : (PLIST_ENTITIES[entity.toLowerCase()] ?? ""),
  );

/** Reads the `blkx` partitions from the UDIF property list; workers have no DOMParser. */
function parsePartitions(plist: string, dataForkOffset: number): Partition[] {
  const key = plist.indexOf("<key>blkx</key>");
  if (key < 0) throw damaged();
  const start = plist.indexOf("<array>", key);
  const end = plist.indexOf("</array>", start);
  if (start < 0 || end < 0) throw damaged();
  const partitions: Partition[] = [];
  // One forward scan; a regex over unclosed <dict> tags would rescan the rest each time.
  for (let cursor = plist.indexOf("<dict>", start); cursor >= 0 && cursor < end;) {
    const close = plist.indexOf("</dict>", cursor);
    if (close < 0 || close > end) throw damaged();
    const dict = plist.slice(cursor + 6, close);
    cursor = plist.indexOf("<dict>", close);
    const data = /<key>Data<\/key>\s*<data>([^<]*)<\/data>/.exec(dict!)?.[1];
    if (data === undefined) continue;
    const name = /<key>(?:CFName|Name)<\/key>\s*<string>([^<]*)<\/string>/.exec(dict!)?.[1] ?? "";
    let table: Uint8Array;
    try {
      table = Uint8Array.from(atob(data.replace(/\s+/g, "")), (char) => char.charCodeAt(0));
    } catch {
      throw damaged();
    }
    partitions.push(parseBlockTable(unescapeXml(name), table, dataForkOffset));
  }
  if (partitions.length === 0) throw damaged();
  return partitions;
}

/** A partition's decompressed bytes, read chunk by chunk with batched range requests. */
class PartitionReader {
  private readonly cache = new Map<Chunk, Uint8Array<ArrayBuffer>>();
  private cached = 0;
  readonly size: number;

  constructor(
    private readonly source: ByteSource,
    private readonly partition: Partition,
  ) {
    const last = partition.chunks.at(-1);
    this.size = last ? last.start + last.length : 0;
  }

  async read(
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array<ArrayBuffer>> {
    signal?.throwIfAborted();
    if (offset < 0 || length < 0 || offset + length > this.size) throw damaged();
    const output = new Uint8Array(length);
    const end = offset + length;
    const chunks = this.partition.chunks.filter(
      (chunk) => chunk.start < end && chunk.start + chunk.length > offset,
    );
    // Hold this read's chunks: loading the rest may evict cached ones before the copy.
    const held = new Map<Chunk, Uint8Array<ArrayBuffer>>();
    for (const chunk of chunks) {
      const bytes = this.cache.get(chunk);
      if (bytes) held.set(chunk, bytes);
    }
    await this.load(
      chunks.filter((chunk) => !held.has(chunk)),
      held,
      signal,
    );
    for (const chunk of chunks) {
      const from = Math.max(offset, chunk.start);
      const to = Math.min(end, chunk.start + chunk.length);
      const bytes = held.get(chunk);
      // Zero and free chunks stay as the zeroed output.
      if (bytes) output.set(bytes.subarray(from - chunk.start, to - chunk.start), from - offset);
    }
    return output;
  }

  private async load(
    chunks: readonly Chunk[],
    into: Map<Chunk, Uint8Array<ArrayBuffer>>,
    signal?: AbortSignal,
  ) {
    const stored = chunks.filter(
      (chunk) => chunk.type !== CHUNK_ZERO && chunk.type !== CHUNK_IGNORE,
    );
    for (const chunk of stored)
      if (chunk.type !== CHUNK_RAW && chunk.type !== CHUNK_ZLIB && chunk.type !== CHUNK_ADC)
        throw new PreviewError({ code: "disk-image-compression-unsupported" });
    // Adjacent compressed chunks share one request.
    const sorted = stored.toSorted((a, b) => a.compressedOffset - b.compressedOffset);
    const groups: Chunk[][] = [];
    for (const chunk of sorted) {
      const group = groups.at(-1);
      const last = group?.at(-1);
      if (
        group &&
        last &&
        last.compressedOffset + last.compressedLength === chunk.compressedOffset &&
        chunk.compressedOffset + chunk.compressedLength - group[0]!.compressedOffset <=
          MAX_REQUEST_BYTES
      )
        group.push(chunk);
      else groups.push([chunk]);
    }
    for (const group of groups) {
      signal?.throwIfAborted();
      const first = group[0]!;
      const last = group.at(-1)!;
      const base = first.compressedOffset;
      const bytes = await this.source.read(
        base,
        last.compressedOffset + last.compressedLength - base,
        signal,
      );
      // One chunk at a time, so only one decompressed buffer is allocated at once.
      for (const chunk of group) {
        signal?.throwIfAborted();
        const input = bytes.subarray(
          chunk.compressedOffset - base,
          chunk.compressedOffset - base + chunk.compressedLength,
        );
        if (chunk.type === CHUNK_RAW && input.length !== chunk.length) throw damaged();
        const output =
          chunk.type === CHUNK_RAW
            ? input.slice()
            : chunk.type === CHUNK_ADC
              ? decompressAdc(input, chunk.length)
              : await inflate(input.slice(), chunk.length, signal);
        signal?.throwIfAborted();
        into.set(chunk, output);
        this.remember(chunk, output);
      }
    }
  }

  private remember(chunk: Chunk, bytes: Uint8Array<ArrayBuffer>) {
    const previous = this.cache.get(chunk);
    if (previous) this.cached -= previous.length;
    this.cache.set(chunk, bytes);
    this.cached += bytes.length;
    for (const [key, value] of this.cache) {
      if (this.cached <= CACHE_BYTES) break;
      if (key === chunk) continue;
      this.cache.delete(key);
      this.cached -= value.length;
    }
  }
}

interface Extent {
  readonly start: number;
  readonly count: number;
}

interface Fork {
  readonly size: number;
  readonly blocks: number;
  readonly extents: readonly Extent[];
}

function parseFork(view: DataView, at: number): Fork {
  const extents: Extent[] = [];
  for (let index = 0; index < 8; index++) {
    const count = view.getUint32(at + 20 + index * 8);
    if (count === 0) break;
    extents.push({ start: view.getUint32(at + 16 + index * 8), count });
  }
  return { size: u64(view, at), blocks: view.getUint32(at + 12), extents };
}

const HFS_EPOCH_OFFSET = 2_082_844_800;
const hfsDate = (seconds: number) =>
  seconds === 0 ? null : new Date((seconds - HFS_EPOCH_OFFSET) * 1000).toISOString();

const utf16 = (bytes: Uint8Array, at: number, length: number) => {
  let text = "";
  const view = viewOf(bytes);
  for (let index = 0; index < length; index++)
    text += String.fromCharCode(view.getUint16(at + index * 2));
  return text;
};

const PRIVATE_FILES = "\0\0\0\0HFS+ Private Data";
const PRIVATE_DIRECTORIES = ".HFS+ Private Directory Data\r";
const HIDDEN_ROOT_NAMES = new Set([
  PRIVATE_FILES,
  PRIVATE_DIRECTORIES,
  ".journal",
  ".journal_info_block",
]);
const ROOT_FOLDER_ID = 2;
const UF_COMPRESSED = 0x20;

interface CatalogFile {
  readonly parentId: number;
  readonly name: string;
  readonly fileId: number;
  readonly fork: Fork;
  readonly modified: string | null;
  readonly type: string;
  readonly creator: string;
  readonly linkId: number;
  readonly compressed: boolean;
}

export interface DiskImageListing {
  readonly volume: string;
  readonly entries: ArchiveEntry[];
  /** Reads a listed file's contents. */
  readonly readFile: (
    path: string,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<Uint8Array<ArrayBuffer>>;
}

class HfsVolume {
  private constructor(
    private readonly disk: PartitionReader,
    private readonly blockSize: number,
    private readonly overflow: Map<string, Extent[]>,
  ) {}

  static async open(disk: PartitionReader) {
    const header = await disk.read(1024, 512);
    const view = viewOf(header);
    const signature = ascii(header, 0, 2);
    if (signature !== "H+" && signature !== "HX") return null;
    const blockSize = view.getUint32(40);
    if (blockSize < 512 || blockSize > 1 << 20 || (blockSize & (blockSize - 1)) !== 0)
      throw damaged();
    const volume = new HfsVolume(disk, blockSize, new Map());
    const extentsFork = parseFork(view, 192);
    let overflowExtents = 0;
    if (extentsFork.size > 0)
      await volume.walkLeaves(extentsFork, (node, offset) => {
        const record = viewOf(node);
        if (record.getUint16(offset) !== 10) return;
        const forkType = node[offset + 2]!;
        const fileId = record.getUint32(offset + 4);
        const extents = volume.overflow.get(`${fileId}:${forkType}`) ?? [];
        for (let index = 0; index < 8; index++) {
          const count = record.getUint32(offset + 12 + index * 8 + 4);
          if (count === 0) break;
          if (++overflowExtents > MAX_OVERFLOW_EXTENTS) throw damaged();
          extents.push({ start: record.getUint32(offset + 12 + index * 8), count });
        }
        volume.overflow.set(`${fileId}:${forkType}`, extents);
      });
    return { volume, catalog: parseFork(view, 272) };
  }

  private extentsOf(fileId: number, fork: Fork) {
    const extents = [...fork.extents];
    const listed = extents.reduce((sum, extent) => sum + extent.count, 0);
    if (listed < fork.blocks) extents.push(...(this.overflow.get(`${fileId}:0`) ?? []));
    return extents;
  }

  async readFork(fileId: number, fork: Fork, length = fork.size, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const output = new Uint8Array(length);
    let written = 0;
    for (const extent of this.extentsOf(fileId, fork)) {
      signal?.throwIfAborted();
      if (written >= length) break;
      const take = Math.min(extent.count * this.blockSize, length - written);
      output.set(await this.disk.read(extent.start * this.blockSize, take, signal), written);
      written += take;
    }
    if (written < length) throw damaged();
    return output;
  }

  /** Visits every record in a B-tree's leaf chain. */
  async walkLeaves(
    fork: Fork,
    visit: (node: Uint8Array<ArrayBuffer>, offset: number) => void,
    fileId = 3,
  ) {
    if (fork.size > MAX_CATALOG_BYTES) throw new PreviewError({ code: "disk-image-too-large" });
    const tree = await this.readFork(fileId, fork);
    const view = viewOf(tree);
    const nodeSize = view.getUint16(32);
    if (nodeSize < 512 || nodeSize > 32768 || tree.length < nodeSize) throw damaged();
    const totalNodes = Math.min(view.getUint32(36), Math.floor(tree.length / nodeSize));
    let next = view.getUint32(24);
    const visited = new Set<number>();
    while (next !== 0) {
      // A leaf chain that loops back would visit its records again.
      if (visited.has(next) || next >= totalNodes) throw damaged();
      visited.add(next);
      const node = tree.subarray(next * nodeSize, (next + 1) * nodeSize);
      const nodeView = viewOf(node);
      if (nodeView.getInt8(8) !== -1) throw damaged();
      const records = nodeView.getUint16(10);
      for (let index = 0; index < records; index++) {
        const offset = nodeView.getUint16(nodeSize - 2 * (index + 1));
        if (offset < 14 || offset >= nodeSize - 2 * records) throw damaged();
        visit(node, offset);
      }
      next = nodeView.getUint32(0);
    }
  }
}

export async function listDiskImage(source: ByteSource): Promise<DiskImageListing> {
  const trailer = await source.read(source.size - SECTOR, SECTOR);
  if (ascii(trailer, 0, 4) !== "koly") {
    const head = await source.read(0, Math.min(8, source.size));
    if (["encrcdsa", "cdsaencr"].includes(ascii(head, 0, 8)))
      throw new PreviewError({ code: "disk-image-encrypted" });
    throw new PreviewError({ code: "disk-image-unsupported" });
  }
  const trailerView = viewOf(trailer);
  const plistOffset = u64(trailerView, 216);
  const plistLength = u64(trailerView, 224);
  if (plistLength === 0) throw new PreviewError({ code: "disk-image-unsupported" });
  if (plistLength > MAX_PLIST_BYTES) throw new PreviewError({ code: "archive-metadata-too-large" });
  if (plistOffset + plistLength > source.size) throw damaged();
  const plist = new TextDecoder().decode(await source.read(plistOffset, plistLength));
  const partitions = parsePartitions(plist, u64(trailerView, 24));
  let apfs = false;
  let empty = false;
  let failure: unknown;
  let catalogFailure: unknown;
  for (const partition of partitions) {
    // UDIF names end in "(<type> : <index>)". A name without one is only a volume label, so
    // the partition is probed instead of being skipped by a word in it.
    const type = /\(([^():]+):\s*-?\d+\)\s*$/.exec(partition.name)?.[1] ?? "";
    if (/Apple_APFS/i.test(type)) {
      apfs = true;
      continue;
    }
    // Partition maps, free space and the GPT copies cannot hold a volume.
    if (/\b(?:MBR|GPT|DDM)\b|Apple_Free|Apple_partition_map|Driver|Patches/i.test(type)) continue;
    const disk = new PartitionReader(source, partition);
    if (disk.size < 1536) continue;
    let opened: Awaited<ReturnType<typeof HfsVolume.open>>;
    try {
      opened = await HfsVolume.open(disk);
      if (!opened && ascii(await disk.read(0, 64), 32, 4) === "NXSB") apfs = true;
    } catch (error) {
      // One unreadable partition must not hide a later volume.
      failure ??= error;
      continue;
    }
    if (!opened) continue;
    let listing: DiskImageListing | null;
    try {
      listing = await readCatalog(opened.volume, opened.catalog);
    } catch (error) {
      // An unreadable catalog must not hide a later volume, nor pass for an empty one.
      catalogFailure ??= error;
      continue;
    }
    // An empty volume, such as a blank scratch partition, must not hide a later one.
    if (listing) return listing;
    empty = true;
  }
  if (catalogFailure) throw catalogFailure;
  if (empty) throw new PreviewError({ code: "archive-empty" });
  if (apfs) throw new PreviewError({ code: "disk-image-apfs" });
  throw failure ?? new PreviewError({ code: "disk-image-unsupported" });
}

/** Lists a volume's catalog, or null when it holds no entries. */
async function readCatalog(volume: HfsVolume, catalog: Fork): Promise<DiskImageListing | null> {
  const folders = new Map<number, { parentId: number; name: string; modified: string | null }>();
  const files: CatalogFile[] = [];
  let volumeName = "";
  let records = 0;
  await volume.walkLeaves(
    catalog,
    (node, offset) => {
      if (++records > DISK_IMAGE_MAX_ENTRIES * 2)
        throw new PreviewError({ code: "disk-image-too-many-entries" });
      const view = viewOf(node);
      const keyLength = view.getUint16(offset);
      const parentId = view.getUint32(offset + 2);
      const nameLength = view.getUint16(offset + 6);
      if (keyLength < 6 || 8 + nameLength * 2 > keyLength + 2) throw damaged();
      const name = utf16(node, offset + 8, nameLength).normalize("NFC");
      const data = offset + 2 + keyLength;
      if (data + 2 > node.length) throw damaged();
      const type = view.getInt16(data);
      if (type === 1) {
        if (data + 88 > node.length) throw damaged();
        const folderId = view.getUint32(data + 8);
        if (folderId === ROOT_FOLDER_ID) volumeName = name;
        folders.set(folderId, { parentId, name, modified: hfsDate(view.getUint32(data + 16)) });
      } else if (type === 2) {
        if (data + 248 > node.length) throw damaged();
        files.push({
          parentId,
          name,
          fileId: view.getUint32(data + 8),
          modified: hfsDate(view.getUint32(data + 16)),
          compressed: (node[data + 41]! & UF_COMPRESSED) !== 0,
          linkId: view.getUint32(data + 44),
          type: ascii(node, data + 48, 4),
          creator: ascii(node, data + 52, 4),
          fork: parseFork(view, data + 88),
        });
      }
    },
    4,
  );

  const hiddenFolders = new Set<number>();
  for (const [id, folder] of folders)
    if (folder.parentId === ROOT_FOLDER_ID && HIDDEN_ROOT_NAMES.has(folder.name))
      hiddenFolders.add(id);
  const paths = new Map<number, string | null>([[ROOT_FOLDER_ID, ""]]);
  const folderPath = (id: number, depth = 0): string | null => {
    const known = paths.get(id);
    if (known !== undefined) return known;
    const folder = folders.get(id);
    if (!folder || depth > 512 || hiddenFolders.has(id)) {
      paths.set(id, null);
      return null;
    }
    const parent = folderPath(folder.parentId, depth + 1);
    const joined = parent === null ? null : parent ? `${parent}/${folder.name}` : folder.name;
    // Cached parents restart the depth count, so bound the path itself.
    const path = joined !== null && joined.length <= MAX_PATH_LENGTH ? joined : null;
    paths.set(id, path);
    return path;
  };

  // Hard links point at an inode file kept in the hidden private folder.
  const privateFolder = [...folders].find(
    ([, folder]) => folder.parentId === ROOT_FOLDER_ID && folder.name === PRIVATE_FILES,
  )?.[0];
  const inodes = new Map(
    files
      .filter((file) => file.parentId === privateFolder && file.name.startsWith("iNode"))
      .map((file) => [file.name, file] as const),
  );
  const resolve = (file: CatalogFile) =>
    file.type === "hlnk" && file.creator === "hfs+"
      ? (inodes.get(`iNode${file.linkId}`) ?? file)
      : file;

  const entries: ArchiveEntry[] = [];
  const contents = new Map<string, CatalogFile>();
  for (const [id, folder] of folders) {
    if (id === ROOT_FOLDER_ID) continue;
    const path = folderPath(id);
    if (path) entries.push({ path, size: 0, directory: true, modified: folder.modified });
  }
  for (const file of files) {
    const parent = folderPath(file.parentId);
    if (parent === null) continue;
    if (file.parentId === ROOT_FOLDER_ID && HIDDEN_ROOT_NAMES.has(file.name)) continue;
    const path = parent ? `${parent}/${file.name}` : file.name;
    const target = resolve(file);
    contents.set(path, target);
    entries.push({ path, size: target.fork.size, directory: false, modified: file.modified });
  }
  if (entries.length > DISK_IMAGE_MAX_ENTRIES)
    throw new PreviewError({ code: "disk-image-too-many-entries" });
  if (entries.length === 0) return null;

  // Show where top-level symlinks lead, such as the usual Applications shortcut.
  for (const entry of entries) {
    const file = contents.get(entry.path);
    if (!file || entry.path.includes("/") || file.type !== "slnk" || file.creator !== "rhap")
      continue;
    if (file.fork.size === 0 || file.fork.size > 1024) continue;
    entry.link = new TextDecoder().decode(await volume.readFork(file.fileId, file.fork));
  }

  return {
    volume: volumeName,
    entries,
    readFile: async (path, limit, signal) => {
      signal?.throwIfAborted();
      const file = contents.get(path);
      if (!file) throw new PreviewError({ code: "archive-entry-unavailable" });
      if (file.compressed) throw new PreviewError({ code: "disk-image-entry-compressed" });
      if (file.fork.size > limit) throw new PreviewError({ code: "archive-entry-too-large" });
      return volume.readFork(file.fileId, file.fork, file.fork.size, signal);
    },
  };
}
