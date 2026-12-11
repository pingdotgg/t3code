import {
  CrossReviewError,
  CrossReviewLoop,
  type CrossReviewLoopId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const LoopJson = Schema.fromJsonString(CrossReviewLoop);
const encodeLoop = Schema.encodeEffect(LoopJson);
const decodeLoop = Schema.decodeUnknownEffect(LoopJson);

interface LoopRow {
  readonly loop_id: string;
  readonly payload_json: string;
}

const storeError = (problem: string) => (cause: unknown) =>
  new CrossReviewError({
    problem: `${problem}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

export class CrossReviewStore extends Context.Service<
  CrossReviewStore,
  {
    readonly put: (loop: CrossReviewLoop) => Effect.Effect<void, CrossReviewError>;
    readonly get: (
      loopId: CrossReviewLoopId,
    ) => Effect.Effect<CrossReviewLoop | null, CrossReviewError>;
    /** Oldest first. */
    readonly listThread: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<CrossReviewLoop>, CrossReviewError>;
    readonly listActive: () => Effect.Effect<ReadonlyArray<CrossReviewLoop>, CrossReviewError>;
  }
>()("t3/crossReview/CrossReviewStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Created here rather than as a numbered migration: this fork's migration ids would collide
  // with the ones upstream adds next, and the migrator skips ids by number.
  yield* sql`CREATE TABLE IF NOT EXISTS k2_cross_review_loops (
    loop_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    phase TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS k2_cross_review_loops_thread
    ON k2_cross_review_loops (thread_id, created_at)`;

  // A row this build cannot read is left alone and skipped, never rewritten.
  const decodeRows = (rows: ReadonlyArray<LoopRow>) =>
    Effect.forEach(rows, (row) =>
      decodeLoop(row.payload_json).pipe(
        Effect.map((loop): ReadonlyArray<CrossReviewLoop> => [loop]),
        Effect.catch((cause) =>
          Effect.logWarning("Skipped a cross-review loop this build cannot read", {
            loopId: row.loop_id,
            cause: String(cause),
          }).pipe(Effect.as([])),
        ),
      ),
    ).pipe(Effect.map((loops) => loops.flat()));

  return CrossReviewStore.of({
    put: Effect.fn("CrossReviewStore.put")(function* (loop) {
      const payload = yield* encodeLoop(loop).pipe(
        Effect.mapError(storeError("Could not encode the cross-review loop")),
      );
      yield* sql`INSERT INTO k2_cross_review_loops
          (loop_id, thread_id, phase, payload_json, created_at, updated_at)
        VALUES (${loop.id}, ${loop.threadId}, ${loop.phase}, ${payload}, ${loop.createdAt}, ${loop.updatedAt})
        ON CONFLICT (loop_id) DO UPDATE SET
          phase = excluded.phase,
          payload_json = excluded.payload_json,
          updated_at = excluded.updated_at`.pipe(
        Effect.mapError(storeError("Could not save the cross-review loop")),
      );
    }),
    get: Effect.fn("CrossReviewStore.get")(function* (loopId) {
      const rows = yield* sql<LoopRow>`SELECT loop_id, payload_json FROM k2_cross_review_loops
        WHERE loop_id = ${loopId}`.pipe(
        Effect.mapError(storeError("Could not read the cross-review loop")),
      );
      const loops = yield* decodeRows(rows);
      return loops[0] ?? null;
    }),
    listThread: Effect.fn("CrossReviewStore.listThread")(function* (threadId) {
      const rows = yield* sql<LoopRow>`SELECT loop_id, payload_json FROM k2_cross_review_loops
        WHERE thread_id = ${threadId} ORDER BY created_at, loop_id`.pipe(
        Effect.mapError(storeError("Could not read the thread's cross-review loops")),
      );
      return yield* decodeRows(rows);
    }),
    listActive: Effect.fn("CrossReviewStore.listActive")(function* () {
      const rows = yield* sql<LoopRow>`SELECT loop_id, payload_json FROM k2_cross_review_loops
        WHERE phase <> 'finished' ORDER BY created_at, loop_id`.pipe(
        Effect.mapError(storeError("Could not read the active cross-review loops")),
      );
      return yield* decodeRows(rows);
    }),
  });
});

export const layer = Layer.effect(CrossReviewStore, make);
