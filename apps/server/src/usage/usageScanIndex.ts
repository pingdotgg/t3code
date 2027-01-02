// oxlint-disable effecttsgo/node-builtin-import -- Random access to the immutable snapshot from synchronous aggregation.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";
import * as NodeTimersPromises from "node:timers/promises";

import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type { TranscriptUsageFormat } from "@t3tools/provider-core/server/usage";
import type { PreAggregatedFileRollup } from "./usageAggregation.ts";
import {
  decodeScanCache,
  type CachedFile,
  type ScanCache,
  type ScanLayout,
} from "./usageScanCache.ts";

// Bump when changing the scan decoder or how records are priced and aggregated.
export const SCAN_INDEX_FILE_NAME = "usage-scan-index-v1";

type Formats = ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>;
type Summary = Pick<CachedFile, "provider" | "size" | "mtimeMs" | "malformedRecords"> & {
  readonly recordCount: number;
  readonly models: readonly { readonly model: string; readonly rateModel?: string }[];
  readonly sessionIds: readonly string[];
  readonly rollup?: PreAggregatedFileRollup;
};
type Row = readonly [path: string, offset: number, length: number, summary: Summary | null];

export interface ScanIndex {
  readonly header: object;
  readonly rows: readonly Row[];
  readonly context: string;
  readonly keys: string;
}

function snapshotIdentity(stat: NodeFS.BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
}

function checksum(identity: string, payload: string) {
  return NodeCrypto.createHash("sha256").update(identity).update(payload).digest("hex");
}

// The index is disposable. Its offsets refer to exactly one immutable JSON snapshot. Keep the
// file open so a concurrent atomic replacement cannot change what a later record read returns.
export function readIndex(fd: number, contents: string) {
  const payload = contents.slice(64);
  const identity = snapshotIdentity(NodeFS.fstatSync(fd, { bigint: true }));
  if (contents.slice(0, 64) !== checksum(identity, payload)) return;
  return JSON.parse(payload) as ScanIndex;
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

function keyHash(key: string, files: number) {
  // Spend spare integer bits on a second discriminator to avoid loading a large unrelated file.
  const extra = Math.floor(2 ** 21 / files);
  return NodeZlib.crc32(key) * extra + (NodeZlib.crc32(key.slice(0, key.length >>> 1)) % extra);
}

export async function buildIndex(
  fd: number,
  layout: ScanLayout,
  context: string,
  summarize: (path: string) => (Summary & { keys: () => readonly string[] }) | undefined,
) {
  const { header, ranges } = layout;
  if (!header || !ranges.size) return;
  const stat = NodeFS.fstatSync(fd, { bigint: true });
  // The writer ends with the header, including a random baseId. Another server could
  // already have replaced this file between our rename and open.
  const tail = "}," + JSON.stringify(header).slice(1);
  const bytes = Buffer.byteLength(tail);
  if (read(fd, Number(stat.size) - bytes, bytes) !== tail) return;
  const rows: Row[] = [];
  const keys: (() => readonly string[])[] = [];
  let count = 0;
  for (const [path, [offset, length]] of ranges) {
    const entry = summarize(path);
    if (entry) {
      const { keys: ids, ...summary } = entry;
      rows.push([path, offset, length, summary]);
      keys.push(ids);
      count += summary.recordCount;
    } else {
      rows.push([path, offset, length, null]);
      keys.push(() => []);
    }
  }
  if (!count || rows.length * 2 ** 32 > Number.MAX_SAFE_INTEGER) return;
  // Sort (CRC, file number) pairs in one dense array. Hashes only select candidates.
  // The existing deduper compares the original strings, including on hash collisions.
  const lookup = new Float64Array(count);
  let i = 0;
  let batch = 0;
  for (const [file, ids] of keys.entries()) {
    for (const id of ids()) lookup[i++] = keyHash(id, rows.length) * rows.length + file;
    if (i - batch >= 16_384) {
      await NodeTimersPromises.setImmediate();
      batch = i;
    }
  }
  if (i !== count) return;
  lookup.sort();
  const index = { header, rows, context, keys: Buffer.from(lookup.buffer).toString("base64") };
  const payload = JSON.stringify(index);
  return { contents: checksum(snapshotIdentity(stat), payload) + payload, index };
}

export function openIndex(
  fd: number,
  { header, rows, context, keys }: ScanIndex,
  formats: Formats,
  register: (entry: CachedFile, summary: Summary, context: string) => void,
) {
  const files: Record<string, unknown> = Object.create(null);
  const indexed: ScanCache = new Map();
  const paths: string[] = [];
  for (const [path, offset, length, summary] of rows) {
    paths.push(path);
    const load = () => JSON.parse(read(fd, offset, length)) as unknown;
    if (summary === null) {
      Object.defineProperty(files, path, { enumerable: true, get: load });
      continue;
    }
    files[path] = null;
    const decode = () => {
      const entry = decodeScanCache({ ...header, files: { [path]: load() } }, formats).get(path);
      if (!entry || entry.records.length !== summary.recordCount)
        throw new Error("Invalid usage snapshot");
      return entry;
    };
    const entry: CachedFile = {
      size: summary.size,
      mtimeMs: summary.mtimeMs,
      provider: summary.provider,
      indexed: { count: summary.recordCount, read: decode },
      malformedRecords: summary.malformedRecords,
      tailRecords: [],
      get records() {
        return decode().records;
      },
      get position() {
        return decode().position;
      },
    };
    register(entry, summary, context);
    indexed.set(path, entry);
  }

  const buffer = Buffer.from(keys, "base64");
  const lookup = new Float64Array(buffer.buffer, buffer.byteOffset, buffer.length / 8);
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
  return { document: { ...header, files }, indexed, visit };
}
