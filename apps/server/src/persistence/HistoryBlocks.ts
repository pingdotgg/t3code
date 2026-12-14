// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hash the header and compressed bytes incrementally without a second block allocation.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

export const MAX_HISTORY_BLOCK_BYTES = 256 * 1024;
export const MAX_HISTORY_BLOCK_ROWS = 1024;
const MAX_COMPRESSED_BYTES = MAX_HISTORY_BLOCK_BYTES + 2048;
const MAX_KEY_BYTES = 4096;
const MAX_COLUMNS = 64;
const VERSION = 1;
const CODEC = "zstd";

export type HistoryFamily = "nodes" | "items" | "order";
export interface HistoryGroup {
  readonly family: HistoryFamily;
  readonly threadId: string;
  readonly runId: string | null;
}

// Select with SqlClient.SafeIntegers so SQLite INTEGER and REAL stay distinct.
export type HistoryRow = readonly (null | string | bigint | number | Uint8Array)[];
export interface HistoryBlock extends HistoryGroup {
  readonly blockId: number;
  readonly rows: readonly HistoryRow[];
}
export type HistoryBlockHandler = (
  sql: SqlClient.SqlClient,
  block: HistoryBlock,
) => Effect.Effect<void, HistoryBlockError | SqlError.SqlError>;

export class HistoryBlockError extends Schema.TaggedError<HistoryBlockError>()(
  "HistoryBlockError",
  {
    reason: Schema.Literals([
      "limit",
      "format",
      "checksum",
      "identity",
      "transaction",
      "integrity",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `History block verification failed (${this.reason}).`;
  }
}

interface Encoded extends HistoryGroup {
  readonly rawBytes: number;
  readonly rowCount: number;
  readonly payload: Uint8Array;
}

function checksum(block: Encoded) {
  const { family, threadId, runId, rawBytes, rowCount, payload } = block;
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([VERSION, CODEC, family, threadId, runId, rowCount, rawBytes, payload.length]),
    )
    .update(payload)
    .digest();
}

// v1 frames use one byte for the column count, one tag per value and little-endian
// numbers. Text and blobs carry a 32-bit byte length. JSON stays opaque.
export function historyRowBytes(row: HistoryRow) {
  let bytes = 1;
  for (const value of row) {
    if (value === null) bytes++;
    else if (typeof value === "string") bytes += 5 + Buffer.byteLength(value);
    else if (value instanceof Uint8Array) bytes += 5 + value.length;
    else bytes += 9;
  }
  return bytes;
}

function encodeRows(rows: readonly HistoryRow[], length: number) {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  for (const row of rows) {
    offset = bytes.writeUInt8(row.length, offset);
    for (const value of row) {
      if (value === null) {
        bytes[offset++] = 0;
      } else if (typeof value === "bigint") {
        bytes[offset++] = 1;
        offset = bytes.writeBigInt64LE(value, offset);
      } else if (typeof value === "number") {
        bytes[offset++] = 2;
        offset = bytes.writeDoubleLE(value, offset);
      } else if (typeof value === "string") {
        bytes[offset++] = 3;
        const size = bytes.write(value, offset + 4);
        offset = bytes.writeUInt32LE(size, offset) + size;
      } else {
        bytes[offset++] = 4;
        offset = bytes.writeUInt32LE(value.length, offset);
        bytes.set(value, offset);
        offset += value.length;
      }
    }
  }
  return bytes;
}

const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeRows(block: Encoded) {
  const bytes = NodeZlib.zstdDecompressSync(block.payload, {
    maxOutputLength: block.rawBytes,
    params: { [NodeZlib.constants.ZSTD_d_windowLogMax]: 18 },
  });
  if (bytes.length !== block.rawBytes) throw new HistoryBlockError({ reason: "format" });
  const rows: HistoryRow[] = [];
  let offset = 0;
  for (let i = 0; i < block.rowCount; i++) {
    const columns = bytes.readUInt8(offset++);
    if (columns < 1 || columns > MAX_COLUMNS) throw new HistoryBlockError({ reason: "format" });
    const row: HistoryRow[number][] = [];
    for (let j = 0; j < columns; j++) {
      const tag = bytes.readUInt8(offset++);
      if (tag === 0) row.push(null);
      else if (tag === 1) {
        row.push(bytes.readBigInt64LE(offset));
        offset += 8;
      } else if (tag === 2) {
        const value = bytes.readDoubleLE(offset);
        if (Number.isNaN(value)) throw new HistoryBlockError({ reason: "format" });
        row.push(value);
        offset += 8;
      } else if (tag === 3 || tag === 4) {
        const size = bytes.readUInt32LE(offset);
        offset += 4;
        if (size > bytes.length - offset) throw new HistoryBlockError({ reason: "format" });
        const data = bytes.subarray(offset, offset + size);
        row.push(tag === 3 ? text.decode(data) : new Uint8Array(data));
        offset += size;
      } else throw new HistoryBlockError({ reason: "format" });
    }
    rows.push(row);
  }
  if (offset !== bytes.length) throw new HistoryBlockError({ reason: "format" });
  return rows;
}

function rowsEqual(rows: readonly HistoryRow[], other: readonly HistoryRow[]) {
  return (
    rows.length === other.length &&
    rows.every((row, i) => {
      const match = other[i];
      return (
        match !== undefined &&
        row.length === match.length &&
        row.every((value, j) => {
          const cell = match[j];
          return value instanceof Uint8Array
            ? cell instanceof Uint8Array && Buffer.compare(value, cell) === 0
            : Object.is(value, cell);
        })
      );
    })
  );
}

const isHistoryBlockError = Schema.is(HistoryBlockError);

function codecError(cause: unknown) {
  return isHistoryBlockError(cause) ? cause : new HistoryBlockError({ reason: "format", cause });
}

export const prepareHistoryBlock = Effect.fn("HistoryBlocks.prepare")(function* (
  group: HistoryGroup,
  rows: readonly HistoryRow[],
) {
  if (
    rows.length < 1 ||
    rows.length > MAX_HISTORY_BLOCK_ROWS ||
    [group.threadId, group.runId].some(
      (key) =>
        key !== null &&
        (Buffer.byteLength(key) > MAX_KEY_BYTES || key.includes("\0") || !key.isWellFormed()),
    )
  ) {
    return yield* new HistoryBlockError({ reason: "limit" });
  }

  let rawBytes = 0;
  for (const row of rows) {
    if (row.length < 1 || row.length > MAX_COLUMNS) {
      return yield* new HistoryBlockError({ reason: "limit" });
    }
    rawBytes += historyRowBytes(row);
    if (rawBytes > MAX_HISTORY_BLOCK_BYTES) {
      return yield* new HistoryBlockError({ reason: "limit" });
    }
  }
  return yield* Effect.try({
    try: () => {
      const payload = NodeZlib.zstdCompressSync(encodeRows(rows, rawBytes), {
        maxOutputLength: MAX_COMPRESSED_BYTES,
        params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: 3 },
      });
      const encoded = { ...group, rawBytes, rowCount: rows.length, payload };
      if (!rowsEqual(rows, decodeRows(encoded))) {
        throw new HistoryBlockError({ reason: "integrity" });
      }
      return { ...encoded, checksum: checksum(encoded), rows };
    },
    catch: codecError,
  });
});

type Prepared = Effect.Success<ReturnType<typeof prepareHistoryBlock>>;

export const readHistoryBlock = Effect.fn("HistoryBlocks.read")(function* (
  sql: SqlClient.SqlClient,
  family: HistoryFamily,
  blockId: number,
): Effect.fn.Return<HistoryBlock, SqlError.SqlError | HistoryBlockError> {
  if (!Number.isSafeInteger(blockId) || blockId < 1) {
    return yield* new HistoryBlockError({ reason: "identity" });
  }
  // Reject damaged lengths in SQLite before copying a potentially huge blob into JS.
  const [row] = yield* sql<Encoded & { readonly checksum: Uint8Array; readonly supported: number }>`
    SELECT family, thread_id AS threadId, run_id AS runId, raw_bytes AS rawBytes,
           row_count AS rowCount, checksum, payload, version = ${VERSION} AND codec = ${CODEC} AS supported
    FROM history_blocks
    WHERE block_id = ${blockId} AND family = ${family}
      AND row_count BETWEEN 1 AND ${MAX_HISTORY_BLOCK_ROWS}
      AND raw_bytes BETWEEN 1 AND ${MAX_HISTORY_BLOCK_BYTES}
      AND compressed_bytes BETWEEN 1 AND ${MAX_COMPRESSED_BYTES}
      AND length(payload) = compressed_bytes AND length(checksum) = 32
      AND octet_length(thread_id) <= ${MAX_KEY_BYTES} AND instr(thread_id, char(0)) = 0
      AND (run_id IS NULL OR (octet_length(run_id) <= ${MAX_KEY_BYTES} AND instr(run_id, char(0)) = 0))
  `.pipe(Effect.provideService(SqlClient.SafeIntegers, false));
  if (!row) return yield* new HistoryBlockError({ reason: "identity" });
  if (!row.supported) return yield* new HistoryBlockError({ reason: "format" });
  if (!checksum(row).equals(row.checksum)) {
    return yield* new HistoryBlockError({ reason: "checksum" });
  }
  const rows = yield* Effect.try({ try: () => decodeRows(row), catch: codecError });
  return { blockId, family, threadId: row.threadId, runId: row.runId, rows };
});

const requireTransaction = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const transaction = yield* Effect.serviceOption(sql.transactionService);
  if (Option.isNone(transaction)) {
    return yield* new HistoryBlockError({ reason: "transaction" });
  }
  return transaction.value;
});

/** Share decodes for one bounded page. Never reuse them across read snapshots. */
export function makeHistoryBlockReader(sql: SqlClient.SqlClient) {
  const pages = new WeakMap<
    SqlClient.TransactionConnection.Service,
    Map<string, ReturnType<typeof readHistoryBlock>>
  >();
  return Effect.fnUntraced(function* (family: HistoryFamily, blockId: number) {
    const transaction = yield* requireTransaction(sql);
    let cache = pages.get(transaction);
    if (!cache) {
      cache = new Map();
      pages.set(transaction, cache);
    }
    const key = `${family}:${blockId}`;
    let read = cache.get(key);
    if (!read) {
      const pending = yield* Effect.cached(
        readHistoryBlock(sql, family, blockId).pipe(
          Effect.onError(() => Effect.sync(() => cache.delete(key))),
        ),
      );
      // Another fiber can install its read while this one creates the cached effect.
      read = cache.get(key) ?? pending;
      cache.set(key, read);
    }
    return yield* read;
  });
}

/** The caller rechecks eligibility and bytes, publishes lookups and retires ordinary rows in this transaction. */
export const publishHistoryBlock = Effect.fn("HistoryBlocks.publish")(function* (
  sql: SqlClient.SqlClient,
  block: Prepared,
) {
  yield* requireTransaction(sql);
  const [inserted] = yield* sql<{ block_id: number }>`
    INSERT INTO history_blocks
      (family, thread_id, run_id, version, codec, row_count, raw_bytes, compressed_bytes, checksum, payload)
    VALUES (${block.family}, ${block.threadId}, ${block.runId}, ${VERSION}, ${CODEC},
            ${block.rowCount}, ${block.rawBytes}, ${block.payload.length}, ${block.checksum}, ${block.payload})
    RETURNING block_id
  `.pipe(Effect.provideService(SqlClient.SafeIntegers, false));
  if (!inserted) return yield* new HistoryBlockError({ reason: "identity" });
  const stored = yield* readHistoryBlock(sql, block.family, inserted.block_id);
  if (
    stored.threadId !== block.threadId ||
    stored.runId !== block.runId ||
    !rowsEqual(block.rows, stored.rows)
  ) {
    return yield* new HistoryBlockError({ reason: "integrity" });
  }
  return inserted.block_id;
});

export const restoreHistoryBlock = Effect.fn("HistoryBlocks.restore")(function* (
  sql: SqlClient.SqlClient,
  family: HistoryFamily,
  blockId: number,
  restore: HistoryBlockHandler,
) {
  yield* requireTransaction(sql);
  const block = yield* readHistoryBlock(sql, family, blockId);
  yield* restore(sql, block);
  const deleted =
    yield* sql`DELETE FROM history_blocks WHERE block_id = ${blockId} RETURNING block_id`;
  if (deleted.length !== 1) return yield* new HistoryBlockError({ reason: "identity" });
});
