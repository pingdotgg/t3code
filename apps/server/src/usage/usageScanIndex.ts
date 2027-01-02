// oxlint-disable effecttsgo/node-builtin-import -- Random access to the immutable snapshot from synchronous aggregation.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";
import * as NodeTimersPromises from "node:timers/promises";

import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type { TranscriptUsageFormat } from "@t3tools/provider-core/server/usage";
import {
  makeScanFileDecoder,
  type CachedFile,
  type ScanCache,
  type ScanLayout,
  type SavedRollup,
} from "./usageScanCache.ts";

// Bump when changing the summary, the scan decoder or how records are priced and aggregated.
export const SCAN_INDEX_FILE_NAME = "usage-scan-index-v2";
export const LEGACY_SCAN_INDEX_FILE_NAME = "usage-scan-index-v1";

type Formats = ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>;
type Summary = Pick<CachedFile, "provider" | "size" | "mtimeMs" | "malformedRecords"> & {
  readonly fileId: string | undefined;
  readonly saved: SavedRollup | undefined;
  readonly recordCount: number;
  readonly minTimestampMs: number;
  readonly maxTimestampMs: number;
  readonly models: readonly { readonly model: string; readonly rateModel?: string }[];
  readonly sessionIds: readonly string[];
};
type Row = readonly [path: string, offset: number, length: number, summary: Summary | null];

export interface ScanIndex {
  readonly identity: string;
  readonly header: object & { readonly baseId?: string };
  readonly rows: readonly Row[];
  readonly lookup: Float64Array;
}

function snapshotIdentity(file: number | string) {
  const stat =
    typeof file === "number"
      ? NodeFS.fstatSync(file, { bigint: true })
      : NodeFS.statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
}

function checksum(identity: string, data: string) {
  return NodeCrypto.createHash("sha256").update(identity).update(data).digest("hex");
}

export function encodeIndex({ identity, lookup, ...data }: ScanIndex) {
  const payload = JSON.stringify({
    ...data,
    keys: Buffer.from(lookup.buffer, lookup.byteOffset, lookup.byteLength).toString("base64"),
  });
  return [checksum(identity, payload), payload];
}

export function readIndex(fd: number, contents: string) {
  const payload = contents.slice(64);
  const identity = snapshotIdentity(fd);
  if (checksum(identity, payload) !== contents.slice(0, 64)) return;
  const { keys, ...data } = JSON.parse(payload) as Omit<ScanIndex, "lookup" | "identity"> & {
    keys: string;
  };
  const raw = Buffer.from(keys, "base64");
  return {
    ...data,
    identity,
    lookup: new Float64Array(raw.buffer, raw.byteOffset, raw.byteLength / 8),
  };
}

function read(fd: number, offset: number, length: number) {
  const buffer = Buffer.allocUnsafe(length);
  let n = 0;
  while (n < length) {
    const bytes = NodeFS.readSync(fd, buffer, n, length - n, offset + n);
    if (bytes === 0) throw new Error("Truncated usage snapshot");
    n += bytes;
  }
  return buffer.toString("utf8");
}

// The writer ends each snapshot with its header, including a fresh random baseId.
function matchesSnapshot(fd: number, header: object, identity?: string) {
  const size = NodeFS.fstatSync(fd).size;
  if (identity && identity.split("/")[2] !== String(size)) return false;
  const tail = "}," + JSON.stringify(header).slice(1);
  const bytes = Buffer.byteLength(tail);
  return size >= bytes && read(fd, size - bytes, bytes) === tail;
}

function keyHash(key: string, files: number) {
  // Spend spare integer bits on a second discriminator to avoid loading a large unrelated file.
  const extra = Math.floor(2 ** 21 / files);
  return NodeZlib.crc32(key) * extra + (NodeZlib.crc32(key.slice(0, key.length >>> 1)) % extra);
}

export function hashIndexedKeys(file: CachedFile, files: number) {
  // Only files with a key on every record can be indexed.
  return Float64Array.from(file.records, (record) => keyHash(record.dedupeKey!, files));
}

export async function buildIndex(
  fd: number,
  layout: ScanLayout,
  formats: Formats,
  summarize: (entry: CachedFile, path: string) => Summary | undefined,
  current?: ScanCache,
): Promise<ScanIndex | undefined> {
  const { header, ranges } = layout;
  if (!header || !ranges.size || !matchesSnapshot(fd, header)) return;
  const decode = makeScanFileDecoder(header, formats);
  if (!decode || ranges.size * 2 ** 32 > Number.MAX_SAFE_INTEGER) return;
  const rows: Row[] = [];
  // Partition by the high eight bits. Sort each range separately so a large
  // history never needs one uninterrupted sort of millions of keys.
  const groups = Array.from({ length: 256 }, (): number[] => []);
  const referenced = new Set<string>();
  let count = 0;
  let batch = 0;
  // Import one file at a time. The decoder never holds the whole snapshot.
  for (const [path, [offset, length]] of ranges) {
    const raw = current
      ? undefined
      : (JSON.parse(read(fd, offset, length)) as {
          session?: number;
          r: unknown[][];
          t: unknown[][];
        });
    const entry = current ? current.get(path) : decode(raw);
    const summary = entry && summarize(entry, path);
    if (raw && raw.session !== undefined) {
      for (const row of raw.r)
        if (row.length === 3 && typeof row[0] === "string") referenced.add(row[0]);
    }
    const addHash = (hash: number) => {
      const value = hash * ranges.size + rows.length;
      groups[Math.floor(value / 2 ** 45)]!.push(value);
      count++;
    };
    const key = (id: unknown) => {
      if (typeof id === "string") addHash(keyHash(id, ranges.size));
    };
    if (raw) {
      for (const row of raw.r) key(row[8]);
      for (const row of raw.t) key(row[8]);
    } else if (entry && summary) {
      const hashes = layout.indexedKeys?.get(path);
      if (hashes) {
        for (const hash of hashes) addHash(hash);
      } else {
        for (const record of entry.records) key(record.dedupeKey);
      }
    }
    rows.push([path, offset, length, summary ?? null]);
    if (count - batch >= 16_384) {
      await NodeTimersPromises.setImmediate();
      batch = count;
    }
  }
  for (const [i, row] of rows.entries()) {
    if (referenced.has(row[0])) rows[i] = [row[0], row[1], row[2], null];
  }
  if (!count) return;
  const lookup = new Float64Array(count);
  let offset = 0;
  for (const group of groups) {
    if (!group.length) continue;
    lookup.set(group, offset);
    lookup.subarray(offset, offset + group.length).sort();
    offset += group.length;
    await NodeTimersPromises.setImmediate();
  }
  // Keep possible copies on the exact path. A hash collision only costs a raw read.
  for (let i = 1; i < count; i++) {
    const previous = lookup[i - 1]!;
    const next = lookup[i]!;
    if (Math.floor(previous / rows.length) === Math.floor(next / rows.length)) {
      for (const n of [previous, next]) {
        const file = n % rows.length;
        const row = rows[file]!;
        rows[file] = [row[0], row[1], row[2], null];
      }
    }
  }
  return { header, rows, lookup, identity: snapshotIdentity(fd) };
}

class IndexedFile implements CachedFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly provider: UsageProviderKind;
  readonly malformedRecords: readonly number[];
  readonly tailRecords = [];
  readonly indexed: NonNullable<CachedFile["indexed"]>;

  constructor(summary: Summary, indexed: NonNullable<CachedFile["indexed"]>) {
    this.size = summary.size;
    this.mtimeMs = summary.mtimeMs;
    this.provider = summary.provider;
    this.malformedRecords = summary.malformedRecords;
    this.indexed = indexed;
  }

  get records() {
    return this.indexed.read().records;
  }
  get position() {
    return this.indexed.read().position;
  }
}

// Synchronous reads share a lazy handle until the scan or save finishes.
// A full save publishes new offsets and intern tables together under the scan lock.
export function snapshotReader(
  file: string,
  { header, ranges }: ScanLayout,
  formats: Formats,
  identity = snapshotIdentity(file),
) {
  const decode = makeScanFileDecoder(header, formats);
  let fd: number | undefined;
  const open = () => {
    const opened = NodeFS.openSync(file, "r");
    try {
      const current = snapshotIdentity(opened);
      // Timestamps and permissions can change without moving any records.
      if (current !== identity && (!header || !matchesSnapshot(opened, header, identity))) {
        throw new Error("Usage snapshot changed");
      }
      identity = current;
      return opened;
    } catch (error) {
      NodeFS.closeSync(opened);
      throw error;
    }
  };
  return {
    close() {
      if (fd === undefined) return;
      const opened = fd;
      fd = undefined;
      NodeFS.closeSync(opened);
    },
    read(path: string) {
      const range = ranges.get(path);
      if (!range || !decode) throw new Error("Missing indexed usage entry");
      fd ??= open();
      const entry = decode(JSON.parse(read(fd, ...range)));
      if (!entry) throw new Error("Invalid usage snapshot");
      return entry;
    },
  };
}

export async function openIndex(
  fd: number,
  { header, rows, lookup, identity }: ScanIndex,
  file: string,
  readFile: (path: string) => CachedFile,
  formats: Formats,
  register: (entry: CachedFile, summary: Summary) => void,
) {
  const indexed: ScanCache = new Map();
  const paths: string[] = [];
  const layout: ScanLayout = { header, ranges: new Map() };
  const decodeShared = makeScanFileDecoder(header, formats, indexed);
  if (!decodeShared || !header.baseId) throw new Error("Invalid usage snapshot");
  for (const [path, offset, length, summary] of rows) {
    if (paths.length && paths.length % 1024 === 0) await NodeTimersPromises.setImmediate();
    // Lookup keys and changes both refer to the original positions, even for rejected files.
    paths.push(path);
    layout.ranges.set(path, [offset, length]);
    if (summary === null) {
      const raw = decodeShared(JSON.parse(read(fd, offset, length)));
      if (raw) indexed.set(path, raw);
      continue;
    }
    let shared: CachedFile | undefined;
    const entry = new IndexedFile(summary, {
      count: summary.recordCount,
      fileId: summary.fileId,
      read: () => shared ?? readFile(path),
      retain: () => {
        shared ??= readFile(path);
      },
      saved: summary.saved,
    });
    register(entry, summary);
    indexed.set(path, entry);
  }

  const visit = (key: string, match: (path: string) => void) => {
    const first = keyHash(key, paths.length) * paths.length;
    let lo = 0;
    let hi = lookup.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (lookup[mid]! < first) lo = mid + 1;
      else hi = mid;
    }
    for (; lo < lookup.length && lookup[lo]! < first + paths.length; lo++) {
      match(paths[lookup[lo]! - first]!);
    }
  };
  return {
    reader: snapshotReader(file, layout, formats, identity),
    document: header,
    snapshot: {
      files: indexed,
      paths,
      id: header.baseId,
      order: undefined,
      complete: indexed.size === paths.length,
    },
    visit,
  };
}
