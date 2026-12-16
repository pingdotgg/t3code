import type { OrchestrationV2ThreadShellJson } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { lazyLoad } from "../lazyLoad.ts";
import { yieldToHostTimer } from "./hostYield.ts";
import type { StoredOrchestrationShellSnapshot } from "./orchestrationCache.ts";

const ROWS_PER_CHUNK = 32;

// Shell cache codecs compile the shell schema; build them on the first save.
const shellCacheCodecs = lazyLoad(async () => {
  const [{ OrchestrationV2ThreadShellJson }, { StoredOrchestrationShellSnapshot }] =
    await Promise.all([
      import("@t3tools/contracts/orchestrationV2"),
      import("./orchestrationCache.ts"),
    ]);
  const EncodedRows = Schema.Array(Schema.Unknown);
  return {
    encodeThreadChunk: Schema.encodeEffect(Schema.Array(OrchestrationV2ThreadShellJson)),
    encodeEnvelope: Schema.encodeEffect(
      Schema.fromJsonString(
        StoredOrchestrationShellSnapshot.mapFields((fields) => ({
          ...fields,
          snapshot: fields.snapshot.mapFields((snapshotFields) => ({
            ...snapshotFields,
            threads: EncodedRows,
            archivedThreads: EncodedRows,
          })),
        })),
      ),
    ),
  };
});

/**
 * Shell rows are immutable and the shell reducer keeps unchanged rows by
 * reference, so each encoder remembers the canonical encoding of rows it has
 * already encoded successfully and only runs the row codec for new rows.
 *
 * `yieldToHost` defaults to a zero-delay timer.
 */
export function makeStoredShellSnapshotEncoder(
  options: {
    readonly rowsPerChunk?: number;
    readonly yieldToHost?: Effect.Effect<void>;
  } = {},
) {
  const yieldToHost = options.yieldToHost ?? yieldToHostTimer;
  const rowsPerChunk = options.rowsPerChunk ?? ROWS_PER_CHUNK;
  const encodedRows = new WeakMap<OrchestrationV2ThreadShellJson, unknown>();

  return Effect.fnUntraced(function* (stored: typeof StoredOrchestrationShellSnapshot.Type) {
    const { encodeThreadChunk, encodeEnvelope } = yield* shellCacheCodecs;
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
        chunk.forEach((row, index) => encodedRows.set(misses[index]!, row));
      });
    const encodeRows =
      /* Cache encoding runs for shell update batches; avoid tracing each batch. */
      Effect.fnUntraced(function* (rows: ReadonlyArray<OrchestrationV2ThreadShellJson>) {
        let misses: Array<OrchestrationV2ThreadShellJson> = [];
        for (const row of rows) {
          if (encodedRows.has(row)) continue;
          misses.push(row);
          if (misses.length >= rowsPerChunk) {
            yield* encodeMisses(misses);
            misses = [];
          }
        }
        if (misses.length > 0) yield* encodeMisses(misses);
        return rows.map((row) => encodedRows.get(row));
      });

    const { snapshot } = stored;
    const threads = yield* encodeRows(snapshot.threads);
    const archivedThreads = yield* encodeRows(snapshot.archivedThreads);
    if (hasWorked) yield* yieldToHost;
    return yield* encodeEnvelope({
      ...stored,
      snapshot: { ...snapshot, threads, archivedThreads },
    });
  });
}
