import {
  OrchestrationV2ProjectedTurnItemJson,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts";
import {
  omitLocalVisibleTurnItems,
  restoreLocalVisibleTurnItems,
} from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { yieldToHostTimer } from "./hostYield.ts";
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

const decodeCompatible = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([StoredCompactThreadSnapshot, StoredOrchestrationThreadSnapshot]),
  ),
);

const EncodedRows = Schema.Array(Schema.Unknown);
const ProjectionWithEncodedRows = OrchestrationV2ThreadProjectionJson.mapFields((fields) => ({
  ...fields,
  nodes: EncodedRows,
  providerTurns: EncodedRows,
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
const encodeNodeChunk = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson.fields.nodes);
const encodeProviderTurnChunk = Schema.encodeEffect(
  OrchestrationV2ThreadProjectionJson.fields.providerTurns,
);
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

/**
 * Thread saves yield while encoding, so they can finish after a later save, a
 * removal, or an environment clear. Each takes a ticket when it starts; a save
 * writes only while no newer ticket exists for its thread or environment.
 */
export function makeThreadCacheWriteOrder() {
  let latest = 0;
  const tickets = new Map<string, number>();
  const threadKey = (environmentId: string, threadId: string) =>
    `${environmentId}\u0000${threadId}`;
  return {
    beginSave: (environmentId: string, threadId: string) => {
      const ticket = ++latest;
      const key = threadKey(environmentId, threadId);
      tickets.set(key, ticket);
      return () => tickets.get(key) === ticket && (tickets.get(environmentId) ?? 0) < ticket;
    },
    removeThread: (environmentId: string, threadId: string) => {
      tickets.set(threadKey(environmentId, threadId), ++latest);
    },
    clearEnvironment: (environmentId: string) => {
      tickets.set(environmentId, ++latest);
    },
  };
}

/**
 * Caches immutable encoded rows per encoder instance, yields between 2ms slices,
 * and encodes to none once rows exceed `maxJsonLength` before the envelope.
 */
export function makeStoredThreadSnapshotEncoder(options: {
  readonly format: "full" | "compact";
  readonly yieldToHost?: Effect.Effect<void>;
  readonly maxJsonLength?: number;
}) {
  const yieldToHost = options.yieldToHost ?? yieldToHostTimer;
  const maxJsonLength = options.maxJsonLength ?? THREAD_CACHE_MAX_JSON_LENGTH;
  let encodedMessages = new WeakMap<object, EncodedRow>();
  let encodedRuns = new WeakMap<object, EncodedRow>();
  let encodedNodes = new WeakMap<object, EncodedRow>();
  let encodedProviderTurns = new WeakMap<object, EncodedRow>();
  let encodedTurnItems = new WeakMap<object, EncodedRow>();
  let encodedVisibleRows = new WeakMap<object, EncodedRow>();

  const clear = () => {
    encodedMessages = new WeakMap<object, EncodedRow>();
    encodedRuns = new WeakMap<object, EncodedRow>();
    encodedNodes = new WeakMap<object, EncodedRow>();
    encodedProviderTurns = new WeakMap<object, EncodedRow>();
    encodedTurnItems = new WeakMap<object, EncodedRow>();
    encodedVisibleRows = new WeakMap<object, EncodedRow>();
  };

  const encode = Effect.fnUntraced(function* (stored: StoredThread) {
    let hasWorked = false;
    let sliceStartedMs = yield* Clock.currentTimeMillis;
    let length = 0;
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
        const nodes = yield* encodeRows(projection.nodes, encodedNodes, encodeNodeChunk);
        if (nodes === undefined) return undefined;
        const providerTurns = yield* encodeRows(
          projection.providerTurns,
          encodedProviderTurns,
          encodeProviderTurnChunk,
        );
        if (providerTurns === undefined) return undefined;
        if (hasWorked) yield* yieldToHost;
        return {
          ...projection,
          messages,
          runs,
          nodes,
          providerTurns,
          turnItems,
          visibleTurnItems,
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
    // The rest of the projection is not budgeted row by row; a huge one still stays out.
    return payload.length > maxJsonLength ? Option.none<string>() : Option.some(payload);
  });

  return Object.assign(encode, { clear });
}

export const decodeStoredThreadSnapshot = Effect.fn("ThreadCache.decode")(function* (raw: string) {
  const stored = yield* decodeCompatible(raw);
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
