import {
  OrchestrationV2ProjectedTurnItemJson,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts/orchestrationV2";
import {
  omitLocalVisibleTurnItems,
  restoreLocalVisibleTurnItems,
} from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { yieldToHostTimer } from "./hostYield.ts";
import { makeJsonRowReader } from "./jsonRowReader.ts";
import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "./orchestrationCache.ts";

// Keep the full format for web/desktop; older clients discard compact records. 8 can hold
// deferred-turn folds, which a client that reads only 6 would open as work-only folds.
export const COMPACT_THREAD_CACHE_SCHEMA_VERSION = 8 as const;

/**
 * A thread followed live keeps every item it streams, so its projection can grow
 * to hundreds of MB. Larger ones are not cached; reopening loads the bounded window.
 */
const THREAD_CACHE_MAX_JSON_LENGTH = 4 * 1024 * 1024;

const ROWS_PER_CHUNK = 32;
const WORK_SLICE_MS = 2;

const StoredCompactThreadSnapshot = StoredOrchestrationThreadSnapshot.mapFields((fields) => ({
  ...fields,
  // 6 predates deferred-turn folds, so it still reads.
  schemaVersion: Schema.Literals([6, COMPACT_THREAD_CACHE_SCHEMA_VERSION]),
  snapshot: fields.snapshot.mapFields((snapshotFields) => ({
    ...snapshotFields,
    // Required metadata prevents partial compact records from masquerading as full ones.
    turnItemsOmitLocalVisible: Schema.Boolean,
    turnItemCount: Schema.Int,
    visibleTurnItemCount: Schema.Int,
  })),
}));

class InvalidThreadCache extends Schema.TaggedError<InvalidThreadCache>()(
  "InvalidThreadCache",
  {},
) {}

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCompatible = Schema.decodeUnknownEffect(
  Schema.Union([StoredCompactThreadSnapshot, StoredOrchestrationThreadSnapshot]),
);

const hasReadableRows = Schema.is(
  Schema.Struct({
    schemaVersion: Schema.Literals([
      ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
      COMPACT_THREAD_CACHE_SCHEMA_VERSION,
    ]),
    snapshot: Schema.Struct({
      projection: Schema.Struct({
        turnItems: Schema.Array(Schema.Unknown),
        visibleTurnItems: Schema.Array(Schema.Unknown),
        attempts: Schema.Unknown,
        nodes: Schema.Unknown,
        providerTurns: Schema.Unknown,
        messages: Schema.Unknown,
        checkpoints: Schema.Unknown,
      }),
    }),
  }),
);
const readTurnItem = makeJsonRowReader(OrchestrationV2TurnItemJson);
const readVisibleRow = makeJsonRowReader(OrchestrationV2ProjectedTurnItemJson);
const decodeTurnItems = Schema.decodeUnknownOption(
  OrchestrationV2ThreadProjectionJson.fields.turnItems,
);
const decodeVisibleRows = Schema.decodeUnknownOption(
  OrchestrationV2ThreadProjectionJson.fields.visibleTurnItems,
);
// The other tables that grow with a thread's turns. A run's model selection needs the codec.
const { attempts, nodes, providerTurns, messages, checkpoints } =
  OrchestrationV2ThreadProjectionJson.fields;
const readTurnTables = makeJsonRowReader(
  Schema.Struct({ attempts, nodes, providerTurns, messages, checkpoints }),
);
const NO_TURN_TABLES = {
  attempts: [],
  nodes: [],
  providerTurns: [],
  messages: [],
  checkpoints: [],
};

function decodeRows<Row>(
  rows: ReadonlyArray<unknown>,
  read: (row: unknown) => Row | undefined,
  decode: (rows: ReadonlyArray<unknown>) => Option.Option<ReadonlyArray<Row>>,
) {
  const decoded: Array<Row> = [];
  for (const row of rows) {
    const known = read(row);
    if (known !== undefined) {
      decoded.push(known);
      continue;
    }
    const compatible = decode([row]);
    if (Option.isNone(compatible)) return undefined;
    decoded.push(...compatible.value);
  }
  return decoded;
}

// Rows are most of a record, and the codec visits every field of each. Rows this app encoded
// skip it; the rest of the record, and any row not in that form, still go through it.
const decodeRecord = Effect.fnUntraced(function* (record: unknown) {
  if (!hasReadableRows(record)) return yield* decodeCompatible(record);
  const { snapshot } = record;
  const { projection } = snapshot;
  const turnItems = decodeRows(projection.turnItems, readTurnItem, decodeTurnItems);
  const visibleTurnItems = decodeRows(
    projection.visibleTurnItems,
    readVisibleRow,
    decodeVisibleRows,
  );
  // The codec reports what is wrong with the record.
  if (turnItems === undefined || visibleTurnItems === undefined) {
    return yield* decodeCompatible(record);
  }
  const { attempts, nodes, providerTurns, messages, checkpoints } = projection;
  const tables = readTurnTables({ attempts, nodes, providerTurns, messages, checkpoints });
  const stored = yield* decodeCompatible({
    ...record,
    snapshot: {
      ...snapshot,
      projection: {
        ...projection,
        ...(tables && NO_TURN_TABLES),
        turnItems: [],
        visibleTurnItems: [],
      },
    },
  });
  return {
    ...stored,
    snapshot: {
      ...stored.snapshot,
      projection: { ...stored.snapshot.projection, ...tables, turnItems, visibleTurnItems },
    },
  };
});

const EncodedRows = Schema.Array(Schema.Unknown);
const ProjectionWithEncodedRows = OrchestrationV2ThreadProjectionJson.mapFields((fields) => ({
  ...fields,
  attempts: EncodedRows,
  nodes: EncodedRows,
  providerTurns: EncodedRows,
  checkpoints: EncodedRows,
  messages: EncodedRows,
  runs: EncodedRows,
  turnItems: EncodedRows,
  visibleTurnItems: EncodedRows,
}));
const encodeFullEnvelope = Schema.encodeEffect(
  Schema.fromJsonString(
    StoredOrchestrationThreadSnapshot.mapFields((fields) => ({
      ...fields,
      snapshot: fields.snapshot.mapFields((snapshotFields) => ({
        ...snapshotFields,
        projection: ProjectionWithEncodedRows,
      })),
    })),
  ),
);
const encodeCompactEnvelope = Schema.encodeEffect(
  Schema.fromJsonString(
    StoredCompactThreadSnapshot.mapFields((fields) => ({
      ...fields,
      snapshot: fields.snapshot.mapFields((snapshotFields) => ({
        ...snapshotFields,
        projection: ProjectionWithEncodedRows,
      })),
    })),
  ),
);
const encodeMessageChunk = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson.fields.messages);
const encodeRunChunk = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson.fields.runs);
const encodeAttemptChunk = Schema.encodeEffect(attempts);
const encodeNodeChunk = Schema.encodeEffect(nodes);
const encodeProviderTurnChunk = Schema.encodeEffect(providerTurns);
const encodeCheckpointChunk = Schema.encodeEffect(checkpoints);
// Projection array codecs also filter unknown union members on decode; encode known rows directly.
const encodeTurnItemChunk = Schema.encodeEffect(Schema.Array(OrchestrationV2TurnItemJson));
const encodeVisibleRowHeaders = Schema.encodeEffect(
  Schema.Array(
    OrchestrationV2ProjectedTurnItemJson.mapFields((fields) => ({
      ...fields,
      item: Schema.Unknown,
    })),
  ),
);
const encodeVisibleRowChunk = Schema.encodeEffect(
  Schema.Array(OrchestrationV2ProjectedTurnItemJson),
);

type StoredThread = Pick<
  typeof StoredOrchestrationThreadSnapshot.Type,
  "environmentId" | "threadId" | "snapshot"
>;
type Projection = StoredThread["snapshot"]["projection"];

interface EncodedRow {
  readonly encoded: unknown;
  readonly length: number;
}

// The envelope codec copies these rows before stringifying them. Charge repeated references
// each time they occur in JSON, unlike the in-memory retention budget.
function estimateEnvelopeLength(value: unknown, remaining: number): number {
  if (typeof value === "string") return value.length + 2;
  if (value === null || typeof value !== "object") return String(value).length;
  if (DateTime.isDateTime(value)) return 26;
  let length = 2;
  if (Array.isArray(value)) {
    for (const row of value) {
      if (length > remaining) break;
      if (length > 2) length++;
      length += estimateEnvelopeLength(row, remaining - length);
    }
  } else {
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (length > remaining) break;
      const field = record[key];
      if (field === undefined) continue;
      if (length > 2) length++;
      length += key.length + 3;
      length += estimateEnvelopeLength(field, remaining - length);
    }
  }
  return length;
}

const MAX_THREAD_WRITE_TICKETS = 4_096;

/**
 * Reads the cursor from the record's head without decoding it; quotes inside ids are escaped, so
 * the first match is that field. A record with no readable sequence is left for a reader to
 * discard. A restored backup reuses sequences, so those of two `eventLogId`s do not compare.
 */
export function storedThreadIsOlderThan(
  raw: unknown,
  snapshot: Pick<StoredThread["snapshot"], "snapshotSequence" | "eventLogId">,
): boolean {
  if (raw === undefined) return true;
  if (typeof raw !== "string") return false;
  const stored = /"snapshot":\{"snapshotSequence":(\d+)(?:,"eventLogId":"([^"\\]*)")?[,}]/.exec(
    raw,
  );
  if (stored === null) return false;
  const [, sequence, eventLogId] = stored;
  const sameLog =
    eventLogId === undefined ||
    snapshot.eventLogId === undefined ||
    eventLogId === snapshot.eventLogId;
  return !sameLog || Number(sequence) < snapshot.snapshotSequence;
}

/**
 * Thread saves yield while encoding, so they can finish after a later save, a
 * removal, or an environment clear. Those supersede any save still in flight
 * for the thread or environment; only in-flight saves are tracked.
 */
export function makeThreadCacheWriteOrder() {
  const inFlight = new Map<string, { readonly environmentId: string }>();
  const threadKey = (environmentId: string, threadId: string) =>
    `${environmentId}\u0000${threadId}`;
  const beginSave = (environmentId: string, threadId: string) => {
    const key = threadKey(environmentId, threadId);
    const save = { environmentId };
    inFlight.delete(key);
    inFlight.set(key, save);
    if (inFlight.size > MAX_THREAD_WRITE_TICKETS) inFlight.delete(inFlight.keys().next().value!);
    return () => inFlight.get(key) === save;
  };
  return {
    beginSave,
    save: <A, E, R>(
      environmentId: string,
      threadId: string,
      run: (isLatest: () => boolean) => Effect.Effect<A, E, R>,
    ) =>
      Effect.acquireUseRelease(
        Effect.sync(() => beginSave(environmentId, threadId)),
        run,
        (isLatest) =>
          Effect.sync(() => {
            if (isLatest()) inFlight.delete(threadKey(environmentId, threadId));
          }),
      ),
    removeThread: (environmentId: string, threadId: string) => {
      inFlight.delete(threadKey(environmentId, threadId));
    },
    clearEnvironment: (environmentId: string) => {
      for (const [key, save] of inFlight) {
        if (save.environmentId === environmentId) inFlight.delete(key);
      }
    },
  };
}

/**
 * Rows are immutable and the projection reducer keeps unchanged ones by reference,
 * so each encoder caches the encoded rows of the tables every turn adds to and checks
 * the time slice budget before yielding to the host between chunks.
 * Encodes to none once the rows exceed `maxJsonLength`, before the envelope.
 */
export function makeStoredThreadSnapshotEncoder(options: {
  readonly format: "full" | "compact";
  readonly yieldToHost?: Effect.Effect<void>;
  readonly maxJsonLength?: number;
}) {
  const yieldToHost = options.yieldToHost ?? yieldToHostTimer;
  const maxJsonLength = options.maxJsonLength ?? THREAD_CACHE_MAX_JSON_LENGTH;
  const encodedMessages = new WeakMap<object, EncodedRow>();
  const encodedRuns = new WeakMap<object, EncodedRow>();
  const encodedAttempts = new WeakMap<object, EncodedRow>();
  const encodedNodes = new WeakMap<object, EncodedRow>();
  const encodedProviderTurns = new WeakMap<object, EncodedRow>();
  const encodedCheckpoints = new WeakMap<object, EncodedRow>();
  const encodedTurnItems = new WeakMap<object, EncodedRow>();
  const encodedVisibleRows = new WeakMap<object, EncodedRow>();

  return Effect.fnUntraced(function* (stored: StoredThread) {
    let hasWorked = false;
    let sliceStartedMs = yield* Clock.currentTimeMillis;
    let length = estimateEnvelopeLength(
      {
        ...stored.snapshot.projection,
        messages: [],
        runs: [],
        turnItems: [],
        visibleTurnItems: [],
      },
      maxJsonLength,
    );
    if (length > maxJsonLength) return Option.none<string>();
    const encodeRows =
      /* Runs once per thread save inside the traced store call; avoid a span per row list. */
      Effect.fnUntraced(function* <Row extends object>(
        rows: ReadonlyArray<Row>,
        cache: WeakMap<object, EncodedRow>,
        encodeChunk: (
          chunk: ReadonlyArray<Row>,
        ) => Effect.Effect<ReadonlyArray<unknown>, Schema.SchemaError>,
      ) {
        let misses: Array<Row> = [];
        const encodeMisses = Effect.gen(function* () {
          // A host timer per 32 cheap rows can cost more than encoding them; batch within a 2 ms slice.
          if (hasWorked && (yield* Clock.currentTimeMillis) - sliceStartedMs >= WORK_SLICE_MS) {
            yield* yieldToHost;
            sliceStartedMs = yield* Clock.currentTimeMillis;
          }
          hasWorked = true;
          const chunk = yield* encodeChunk(misses);
          chunk.forEach((encoded, index) => {
            const row = { encoded, length: JSON.stringify(encoded).length };
            cache.set(misses[index]!, row);
            length += row.length;
          });
          misses = [];
        });
        for (const row of rows) {
          const cached = cache.get(row);
          if (cached === undefined) misses.push(row);
          else length += cached.length;
          if (misses.length === ROWS_PER_CHUNK) yield* encodeMisses;
          if (length > maxJsonLength) return undefined;
        }
        if (misses.length > 0) yield* encodeMisses;
        if (length > maxJsonLength) return undefined;
        return rows.map((row) => cache.get(row)!.encoded);
      });
    const encodeVisibleRowsChunk = Effect.fnUntraced(function* (
      rows: ReadonlyArray<Projection["visibleTurnItems"][number]>,
    ) {
      // Reuse encoded turnItems only by exact object identity; inherited rows can share IDs.
      const reusedIndices: Array<number> = [];
      const reusedHeaders: Array<
        Omit<Projection["visibleTurnItems"][number], "item"> & { readonly item: unknown }
      > = [];
      const freshIndices: Array<number> = [];
      const freshRows: Array<Projection["visibleTurnItems"][number]> = [];
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index]!;
        const cachedItem = encodedTurnItems.get(row.item);
        if (cachedItem !== undefined) {
          reusedIndices.push(index);
          reusedHeaders.push({ ...row, item: cachedItem.encoded });
        } else {
          freshIndices.push(index);
          freshRows.push(row);
        }
      }
      if (freshRows.length === 0) return yield* encodeVisibleRowHeaders(reusedHeaders);
      if (reusedHeaders.length === 0) return yield* encodeVisibleRowChunk(freshRows);
      const [encodedReused, encodedFresh] = yield* Effect.all([
        encodeVisibleRowHeaders(reusedHeaders),
        encodeVisibleRowChunk(freshRows),
      ]);
      const combined = new Array<unknown>(rows.length);
      reusedIndices.forEach((targetIndex, i) => {
        combined[targetIndex] = encodedReused[i];
      });
      freshIndices.forEach((targetIndex, i) => {
        combined[targetIndex] = encodedFresh[i];
      });
      return combined;
    });
    const encodeProjectionRows =
      /* Runs once per thread save inside the traced store call. */
      Effect.fnUntraced(function* (projection: Projection) {
        const turnItems = yield* encodeRows(
          projection.turnItems,
          encodedTurnItems,
          encodeTurnItemChunk,
        );
        if (turnItems === undefined) return undefined;
        const visibleTurnItems = yield* encodeRows(
          projection.visibleTurnItems,
          encodedVisibleRows,
          encodeVisibleRowsChunk,
        );
        if (visibleTurnItems === undefined) return undefined;
        const messages = yield* encodeRows(
          projection.messages,
          encodedMessages,
          encodeMessageChunk,
        );
        if (messages === undefined) return undefined;
        const runs = yield* encodeRows(projection.runs, encodedRuns, encodeRunChunk);
        if (runs === undefined) return undefined;
        const attempts = yield* encodeRows(
          projection.attempts,
          encodedAttempts,
          encodeAttemptChunk,
        );
        if (attempts === undefined) return undefined;
        const nodes = yield* encodeRows(projection.nodes, encodedNodes, encodeNodeChunk);
        if (nodes === undefined) return undefined;
        const providerTurns = yield* encodeRows(
          projection.providerTurns,
          encodedProviderTurns,
          encodeProviderTurnChunk,
        );
        if (providerTurns === undefined) return undefined;
        const checkpoints = yield* encodeRows(
          projection.checkpoints,
          encodedCheckpoints,
          encodeCheckpointChunk,
        );
        if (checkpoints === undefined) return undefined;
        if (hasWorked) yield* yieldToHost;
        return {
          ...projection,
          turnItems,
          visibleTurnItems,
          messages,
          runs,
          attempts,
          nodes,
          providerTurns,
          checkpoints,
        };
      });

    const { snapshot } = stored;
    let payload: string;
    if (options.format === "full") {
      const projection = yield* encodeProjectionRows(snapshot.projection);
      if (projection === undefined) return Option.none<string>();
      payload = yield* encodeFullEnvelope({
        ...stored,
        schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
        snapshot: { ...snapshot, projection },
      });
    } else {
      const compact = omitLocalVisibleTurnItems(snapshot.projection);
      const projection = yield* encodeProjectionRows(compact ?? snapshot.projection);
      if (projection === undefined) return Option.none<string>();
      payload = yield* encodeCompactEnvelope({
        ...stored,
        schemaVersion: COMPACT_THREAD_CACHE_SCHEMA_VERSION,
        snapshot: {
          ...snapshot,
          projection,
          turnItemsOmitLocalVisible: compact !== null,
          turnItemCount: snapshot.projection.turnItems.length,
          visibleTurnItemCount: snapshot.projection.visibleTurnItems.length,
        },
      });
    }
    // The estimate excludes escapes and envelope headers.
    return payload.length > maxJsonLength ? Option.none<string>() : Option.some(payload);
  });
}

export const decodeStoredThreadSnapshot = Effect.fn("ThreadCache.decode")(function* (raw: string) {
  const stored = yield* decodeRecord(yield* decodeJson(raw));
  if (!("turnItemsOmitLocalVisible" in stored.snapshot)) return stored;
  const { turnItemsOmitLocalVisible, turnItemCount, visibleTurnItemCount, ...snapshot } =
    stored.snapshot;
  const { projection } = snapshot;
  const threadId = projection.thread.id;
  let previousPosition = -1;
  const visibleIds = new Set<string>();
  const validRows = projection.visibleTurnItems.every((row) => {
    const identity = JSON.stringify([row.sourceThreadId, row.sourceItemId]);
    const valid =
      row.sourceItemId === row.item.id &&
      (row.sourceThreadId === row.item.threadId ||
        (row.item.type === "fork" &&
          row.item.source.type === "run" &&
          row.sourceThreadId === row.item.source.threadId)) &&
      (row.visibility !== "local" || row.sourceThreadId === threadId) &&
      (row.visibility !== "inherited" || row.sourceThreadId !== threadId) &&
      row.position > previousPosition &&
      !visibleIds.has(identity);
    previousPosition = row.position;
    visibleIds.add(identity);
    return valid;
  });
  const restored = turnItemsOmitLocalVisible
    ? restoreLocalVisibleTurnItems(projection)
    : projection;
  const itemIds = new Set<string>();
  const validItems = restored.turnItems.every((item) => {
    const valid = item.threadId === threadId && !itemIds.has(item.id);
    itemIds.add(item.id);
    return valid;
  });
  if (
    stored.threadId !== threadId ||
    restored.turnItems.length !== turnItemCount ||
    projection.visibleTurnItems.length !== visibleTurnItemCount ||
    !validRows ||
    !validItems ||
    projection.visibleTurnItems.some(
      (row) => row.sourceThreadId === threadId && !itemIds.has(row.sourceItemId),
    )
  ) {
    return yield* new InvalidThreadCache();
  }
  return { ...stored, snapshot: { ...snapshot, projection: restored } };
});
