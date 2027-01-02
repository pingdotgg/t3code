// oxlint-disable effecttsgo/node-builtin-import -- Random access to the immutable snapshot from synchronous aggregation.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";
import * as NodeTimersPromises from "node:timers/promises";

import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type { TranscriptUsageFormat, UsageRecord } from "@t3tools/provider-core/server/usage";
import type { PreAggregatedFileRollup } from "./usageAggregation.ts";
import {
  makeScanFileDecoder,
  type CachedFile,
  type ScanCache,
  type ScanLayout,
} from "./usageScanCache.ts";

// Bump when changing the scan decoder or how records are priced and aggregated.
export const SCAN_INDEX_FILE_NAME = "usage-scan-index-v1";

type Formats = ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>;
type Summary = Pick<CachedFile, "provider" | "size" | "mtimeMs" | "malformedRecords"> & {
  readonly series?: readonly [offset: number, length: number, checksum: number];
  readonly recordCount: number;
  readonly minTimestampMs: number;
  readonly maxTimestampMs: number;
  readonly models: readonly { readonly model: string; readonly rateModel?: string }[];
  readonly sessionIds: readonly string[];
  readonly rollup?: PreAggregatedFileRollup;
};
type Row = readonly [path: string, offset: number, length: number, summary: Summary | null];

export interface ScanIndex {
  readonly header: object & { readonly baseId?: string };
  readonly rows: readonly Row[];
  readonly context: string;
  readonly lookup: Float64Array;
  readonly series: Buffer | { readonly file: number; readonly start: number };
}

function snapshotIdentity(stat: NodeFS.BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
}

function checksum(fd: number, data: string) {
  const identity = snapshotIdentity(NodeFS.fstatSync(fd, { bigint: true }));
  return NodeCrypto.createHash("sha256").update(identity).update(data).digest("hex");
}

// Only read the optional time series when another time zone splits a day.
const LENGTH_DIGITS = 12;
const PREFIX_SIZE = LENGTH_DIGITS + 64; // SHA-256 in hex

export function encodeIndex(fd: number, { lookup, series, ...data }: ScanIndex) {
  if (!Buffer.isBuffer(series)) throw new Error("Cannot rewrite an open usage index");
  const payload = JSON.stringify({
    ...data,
    keys: Buffer.from(lookup.buffer, lookup.byteOffset, lookup.byteLength).toString("base64"),
  });
  return [
    String(Buffer.byteLength(payload)).padStart(LENGTH_DIGITS, "0"),
    checksum(fd, payload),
    payload,
    series.toString(),
  ];
}

export function readIndex(fd: number, file: number) {
  const length = Number(read(file, 0, LENGTH_DIGITS));
  if (
    !Number.isSafeInteger(length) ||
    length < 0 ||
    length + PREFIX_SIZE > NodeFS.fstatSync(file).size
  )
    return;
  const payload = read(file, PREFIX_SIZE, length);
  if (checksum(fd, payload) !== read(file, LENGTH_DIGITS, 64)) return;
  const { keys, ...data } = JSON.parse(payload) as Omit<ScanIndex, "series" | "lookup"> & {
    keys: string;
  };
  const raw = Buffer.from(keys, "base64");
  return {
    ...data,
    lookup: new Float64Array(raw.buffer, raw.byteOffset, raw.byteLength / 8),
    series: { file, start: PREFIX_SIZE + length },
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

function keyHash(key: string, files: number) {
  // Spend spare integer bits on a second discriminator to avoid loading a large unrelated file.
  const extra = Math.floor(2 ** 21 / files);
  return NodeZlib.crc32(key) * extra + (NodeZlib.crc32(key.slice(0, key.length >>> 1)) % extra);
}

// Preserve the exact addition order on a day boundary. A prefix sum or merging
// sub-day totals would move the final bits of unrounded costs.
function pack(records: readonly UsageRecord[], start: number) {
  const templates: UsageRecord[] = [];
  const data = new Uint32Array(records.length * 8);
  let n = 0;
  let previous: UsageRecord | undefined;
  for (const r of records) {
    if (
      !previous ||
      r.model !== previous.model ||
      r.speed !== previous.speed ||
      r.sessionId !== previous.sessionId ||
      r.rateModel !== previous.rateModel ||
      r.reportedCostUsd !== previous.reportedCostUsd ||
      r.modelCalls !== previous.modelCalls
    ) {
      templates.push({ ...r, dedupeKey: null });
      previous = r;
    }
    if (start + (r.timestampMs - start) !== r.timestampMs) return;
    const t = r.totals;
    for (const x of [
      r.timestampMs - start,
      t.uncachedInputTokens,
      t.cachedInputTokens,
      t.cacheCreationTokens,
      t.outputTokens,
      t.reasoningTokens,
      r.cacheCreation1hTokens ?? 0,
      templates.length - 1,
    ]) {
      if (x >>> 0 !== x) return;
      data[n++] = x;
    }
  }
  return { templates, data: NodeZlib.zstdCompressSync(data).toString("base64") };
}

function unpack(series: NonNullable<ReturnType<typeof pack>>, start: number) {
  const bytes = NodeZlib.zstdDecompressSync(Buffer.from(series.data, "base64"));
  const v = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  const records: UsageRecord[] = [];
  for (let i = 0; i < v.length; i += 8) {
    const t = series.templates[v[i + 7]!]!;
    records.push({
      ...t,
      timestampMs: start + v[i]!,
      cacheCreation1hTokens: v[i + 6]!,
      totals: {
        uncachedInputTokens: v[i + 1]!,
        cachedInputTokens: v[i + 2]!,
        cacheCreationTokens: v[i + 3]!,
        outputTokens: v[i + 4]!,
        reasoningTokens: v[i + 5]!,
      },
    });
  }
  return records;
}

export async function buildIndex(
  fd: number,
  layout: ScanLayout,
  context: string,
  formats: Formats,
  summarize: (entry: CachedFile, path: string) => Summary | undefined,
  current?: ScanCache,
): Promise<ScanIndex | undefined> {
  const { header, ranges } = layout;
  if (!header || !ranges.size) return;
  const stat = NodeFS.fstatSync(fd, { bigint: true });
  // The writer ends with the header, including a random baseId. Another server could
  // already have replaced this file between our rename and open.
  const tail = "}," + JSON.stringify(header).slice(1);
  const bytes = Buffer.byteLength(tail);
  if (read(fd, Number(stat.size) - bytes, bytes) !== tail) return;
  const decode = makeScanFileDecoder(header, formats);
  if (!decode || ranges.size * 2 ** 32 > Number.MAX_SAFE_INTEGER) return;
  const rows: Row[] = [];
  const chunks: Float64Array[] = [];
  const referenced = new Set<string>();
  const blobs: Buffer[] = [];
  let size = 0;
  let count = 0;
  let batch = 0;
  // Project one file at a time. During import there is no decoded snapshot in memory.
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
    const hashes = new Float64Array(
      raw ? raw.r.length + raw.t.length : (summary?.recordCount ?? 0),
    );
    let i = 0;
    const key = (id: unknown) => {
      if (typeof id === "string")
        hashes[i++] = keyHash(id, ranges.size) * ranges.size + rows.length;
    };
    const records = entry && summary ? entry.records : [];
    if (raw) {
      for (const row of raw.r) key(row[8]);
      for (const row of raw.t) key(row[8]);
    } else if (entry && summary) {
      for (const record of records) key(record.dedupeKey);
    }
    chunks.push(hashes.subarray(0, i));
    count += i;
    const series =
      summary &&
      entry &&
      Math.floor(summary.minTimestampMs / 900000) !== Math.floor(summary.maxTimestampMs / 900000)
        ? pack(records, summary.minTimestampMs)
        : undefined;
    const blob = series && Buffer.from(JSON.stringify(series));
    if (summary && blob && blob.length < length) {
      blobs.push(blob);
      rows.push([
        path,
        offset,
        length,
        { ...summary, series: [size, blob.length, NodeZlib.crc32(blob)] },
      ]);
      size += blob.length;
    } else rows.push([path, offset, length, summary ?? null]);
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
  for (const chunk of chunks) {
    lookup.set(chunk, offset);
    offset += chunk.length;
  }
  // Keep possible copies on the exact path. A hash collision only costs a raw read.
  lookup.sort();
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
  return { header, rows, context, lookup, series: Buffer.concat(blobs) };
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

export function openIndex(
  fd: number,
  { header, rows, context, lookup, series }: ScanIndex,
  formats: Formats,
  register: (entry: CachedFile, summary: Summary) => void,
) {
  const indexed: ScanCache = new Map();
  const decodeFile = makeScanFileDecoder(header, formats);
  const decodeShared = makeScanFileDecoder(header, formats, indexed);
  if (!decodeFile || !decodeShared || !header.baseId) throw new Error("Invalid usage snapshot");
  const paths: string[] = [];
  for (const [path, offset, length, summary] of rows) {
    paths.push(path);
    const load = () => JSON.parse(read(fd, offset, length)) as unknown;
    if (summary === null) {
      const raw = decodeShared(load());
      if (!raw) throw new Error("Invalid usage snapshot");
      indexed.set(path, raw);
      continue;
    }
    const decode = () => {
      const entry = decodeFile(load());
      if (!entry || entry.records.length !== summary.recordCount)
        throw new Error("Invalid usage snapshot");
      return entry;
    };
    const entry = new IndexedFile(summary, {
      count: summary.recordCount,
      read: decode,
      reprice: () => {
        if (summary.series) {
          const [offset, length, digest] = summary.series;
          try {
            const text = Buffer.isBuffer(series)
              ? series.toString("utf8", offset, offset + length)
              : read(series.file, series.start + offset, length);
            if (NodeZlib.crc32(text) === digest)
              return unpack(JSON.parse(text), summary.minTimestampMs);
          } catch {
            // A bad optional block never invalidates the authoritative snapshot.
          }
        }
        return decode().records;
      },
      context,
      ...(summary.rollup ? { rollup: summary.rollup } : {}),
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
    document: header,
    snapshot: { files: indexed, paths, id: header.baseId, order: undefined, complete: true },
    visit,
  };
}
