import {
  OrchestrationV2ThreadShellJson,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { yieldToHostTimer } from "./hostYield.ts";
import { StoredOrchestrationShellSnapshot } from "./orchestrationCache.ts";

const ROWS_PER_CHUNK = 32;

const encodeThreadChunk = Schema.encodeEffect(Schema.Array(OrchestrationV2ThreadShellJson));
const EncodedRows = Schema.Array(Schema.Unknown);
const StoredShellEnvelopeObject = StoredOrchestrationShellSnapshot.mapFields((fields) => ({
  ...fields,
  snapshot: fields.snapshot.mapFields((snapshotFields) => ({
    ...snapshotFields,
    threads: EncodedRows,
    archivedThreads: EncodedRows,
  })),
}));
const encodeEnvelopeObject = Schema.encodeEffect(StoredShellEnvelopeObject);

function stringifyObjectWithRawFields(
  record: Readonly<Record<string, unknown>>,
  rawFields: Readonly<Record<string, string>>,
): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    const raw = rawFields[key];
    parts.push(`${JSON.stringify(key)}:${raw !== undefined ? raw : JSON.stringify(value)}`);
  }
  return `{${parts.join(",")}}`;
}

export interface IncrementalShellEncoderOptions {
  readonly rowsPerChunk?: number;
  readonly yieldToHost?: Effect.Effect<void>;
}

/**
 * Encodes individual changed thread rows and the shell envelope (projects, sequence, origin)
 * as plain JSON-safe objects for stores like IndexedDB that persist rows incrementally.
 */
export function makeIncrementalShellSnapshotEncoder(options: IncrementalShellEncoderOptions = {}) {
  const yieldToHost = options.yieldToHost ?? yieldToHostTimer;
  const rowsPerChunk = options.rowsPerChunk ?? ROWS_PER_CHUNK;

  const encodeRows = Effect.fnUntraced(function* (rows: ReadonlyArray<OrchestrationV2ThreadShell>) {
    if (rows.length === 0) return [] as Array<unknown>;
    const encoded: Array<unknown> = [];
    for (let offset = 0; offset < rows.length; offset += rowsPerChunk) {
      if (offset > 0) yield* yieldToHost;
      const chunk = yield* encodeThreadChunk(rows.slice(offset, offset + rowsPerChunk));
      for (const row of chunk) encoded.push(row);
    }
    return encoded;
  });

  const encodeEnvelope = Effect.fnUntraced(function* (
    stored: typeof StoredOrchestrationShellSnapshot.Type,
  ) {
    const encoded = yield* encodeEnvelopeObject({
      ...stored,
      snapshot: { ...stored.snapshot, threads: [], archivedThreads: [] },
    });
    const { threads: _threads, archivedThreads: _archivedThreads, ...snapshot } = encoded.snapshot;
    return {
      schemaVersion: encoded.schemaVersion,
      environmentId: encoded.environmentId,
      snapshot,
      ...(encoded.origin === undefined ? {} : { origin: encoded.origin }),
    };
  });

  return { encodeRows, encodeEnvelope };
}

/**
 * Caches each thread row's serialized JSON by object reference so saves skip re-encoding
 * and re-stringifying unchanged rows. `yieldToHost` defaults to a zero-delay timer.
 */
export function makeStoredShellSnapshotEncoder(options: IncrementalShellEncoderOptions = {}) {
  const yieldToHost = options.yieldToHost ?? yieldToHostTimer;
  const rowsPerChunk = options.rowsPerChunk ?? ROWS_PER_CHUNK;
  const encodedRowJson = new WeakMap<OrchestrationV2ThreadShellJson, string>();

  return Effect.fnUntraced(function* (stored: typeof StoredOrchestrationShellSnapshot.Type) {
    let hasWorked = false;
    const yieldBetweenChunks = Effect.suspend(() => {
      if (hasWorked) return yieldToHost;
      hasWorked = true;
      return Effect.void;
    });
    const encodeMisses =
      /* Cache encoding runs for shell update batches; avoid tracing each batch. */
      Effect.fnUntraced(function* (misses: ReadonlyArray<OrchestrationV2ThreadShellJson>) {
        yield* yieldBetweenChunks;
        const chunk = yield* encodeThreadChunk(misses);
        chunk.forEach((row, index) => encodedRowJson.set(misses[index]!, JSON.stringify(row)));
      });
    const encodeRowsJson =
      /* Cache encoding runs for shell update batches; avoid tracing each batch. */
      Effect.fnUntraced(function* (rows: ReadonlyArray<OrchestrationV2ThreadShellJson>) {
        let misses: Array<OrchestrationV2ThreadShellJson> = [];
        for (const row of rows) {
          if (encodedRowJson.has(row)) continue;
          misses.push(row);
          if (misses.length >= rowsPerChunk) {
            yield* encodeMisses(misses);
            misses = [];
          }
        }
        if (misses.length > 0) yield* encodeMisses(misses);
        return `[${rows.map((row) => encodedRowJson.get(row)!).join(",")}]`;
      });

    const { snapshot } = stored;
    const threadsJson = yield* encodeRowsJson(snapshot.threads);
    const archivedThreadsJson = yield* encodeRowsJson(snapshot.archivedThreads);
    if (hasWorked) yield* yieldToHost;
    const envelope = yield* encodeEnvelopeObject({
      ...stored,
      snapshot: { ...snapshot, threads: [], archivedThreads: [] },
    });
    const snapshotJson = stringifyObjectWithRawFields(envelope.snapshot, {
      threads: threadsJson,
      archivedThreads: archivedThreadsJson,
    });
    return stringifyObjectWithRawFields(envelope, { snapshot: snapshotJson });
  });
}
