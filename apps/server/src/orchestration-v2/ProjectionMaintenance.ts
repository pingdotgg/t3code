import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2TurnItemJson } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import {
  EVENT_LOG_PRUNE_MARK,
  EVENT_LOG_PRUNED_THROUGH,
} from "../persistence/OrchestrationEventStore.ts";
import { isMissingIndexEntry } from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { expiredOutputMark, makeStepRetention, shownThreads } from "./StepRetention.ts";
import * as TurnBlobStore from "./TurnBlobStore.ts";

export class ProjectionMaintenanceError extends Schema.TaggedError<ProjectionMaintenanceError>()(
  "ProjectionMaintenanceError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ProjectionMaintenanceV2Shape {
  /**
   * Deletes events the projections already cover once they are older than the retained history,
   * then purges any deleted thread that still holds conversation content.
   */
  readonly pruneEventStore: (
    betweenPages?: Effect.Effect<void>,
    options?: { readonly offline?: boolean },
  ) => Effect.Effect<
    {
      readonly deletedEventCount: number;
      readonly deletedReceiptCount: number;
      readonly purgedRowCount: number;
      readonly offloadedTurnItemCount: number;
      readonly expiredTurnBlobCount: number;
      /** Blob files no row named, which a crash, a failed write, or a lost sweep left behind. */
      readonly orphanTurnBlobCount: number;
      readonly reclaimableBytes: number;
    },
    ProjectionMaintenanceError
  >;
  /**
   * Removes a deleted thread's conversation, and that of deleted run-fork sources it alone kept.
   * Returns the number of rows removed.
   */
  readonly purgeDeletedThread: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionMaintenanceError>;
  /**
   * Deletes the steps of idle threads, the tool output from before a compaction, and the nodes of
   * finished steps, which repeat their items.
   */
  readonly pruneSteps: (options?: { readonly betweenPages?: Effect.Effect<void> }) => Effect.Effect<
    {
      readonly deletedStepCount: number;
      readonly expiredOutputCount: number;
      readonly deletedNodeCount: number;
    },
    ProjectionMaintenanceError
  >;
}

export class ProjectionMaintenanceV2 extends Context.Service<
  ProjectionMaintenanceV2,
  ProjectionMaintenanceV2Shape
>()("t3/orchestration-v2/ProjectionMaintenance/ProjectionMaintenanceV2") {}

// Reconnect replay and command-id retries read this tail; older cursors resync from a snapshot.
const RETAINED_EVENT_HISTORY = Duration.days(1);
// Small pages bound work on the reader worker and synchronous fallback.
const PAGE_SIZE = 50;
const REFERENCE_SCAN_WINDOW = 1000;
const HEAD_SCAN_STREAMS = 500;
// Bounds how long one purge statement holds the writer: on a real database a 500-row batch of
// turn items took about 400 ms, index and count-trigger work included.
const PURGE_BATCH_SIZE = 50;
// Only the v2 migration made legacy receipts, so every later receipt has a higher rowid. This
// holds the newest legacy thread receipt a pass left, and later passes read no further.
const LEGACY_RECEIPTS_THROUGH = "legacy-receipts-through";
// The highest turn item rowid the blob backfill has examined. Rows written since store their
// bodies in blobs already, so each pass reads only what was added after the previous one.
const TURN_BLOB_BACKFILL_THROUGH = "turn-blob-backfill-through";
// Turn item rows can be megabytes each, so a transaction moves only a few.
const TURN_BLOB_BACKFILL_BATCH_SIZE = 10;
const decodeTurnItemPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);
const encodeTurnItemPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);
// Titles default to the first message, so a tombstone cannot keep the real one.
export const DELETED_THREAD_TITLE = "Deleted thread";

// Every thread_id table that holds conversation text. The thread row stays as the tombstone, and
// the metadata that storage cleanup and usage history still read (checkpoints, provider sessions,
// provider turns, run attempts, context transfers) stays with it. Storage cleanup removes the
// checkpoint rows itself, once the refs they name are gone.
export const DELETED_THREAD_CONTENT_TABLES = [
  "orchestration_v2_turn_item_positions",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_runs",
  "orchestration_v2_projection_subagents",
  "orchestration_v2_projection_context_handoffs",
  "orchestration_v2_projection_runtime_requests",
  "orchestration_v2_projection_plans",
  "mcp_app_model_context",
  // A legacy thread's transcript source; deleting it means the importer has nothing to restore.
  "projection_thread_messages",
] as const;

type MetadataRow = {
  readonly projection_name: string;
  readonly last_sequence: number;
  readonly updated_at: string;
};

export const layer: Layer.Layer<ProjectionMaintenanceV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionMaintenanceV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const turnBlobs = yield* TurnBlobStore.TurnBlobStore;

    // Database recovery can leave blank payloads, and one malformed read fails the whole statement.
    // Only CASE guarantees that json_valid is checked first.
    const promptSequence = sql`CASE WHEN json_valid(payload_json) THEN
      CASE WHEN json_type(payload_json, '$.promptSequence') = 'integer'
        THEN json_extract(payload_json, '$.promptSequence') END
    END`;
    const isRunning = sql`(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.status') END
    ) IS 'running'`;

    const writeMetadata = (name: string, sequence: number, at: DateTime.Utc) => sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      )
      VALUES (
        ${name},
        ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
        ${sequence},
        ${DateTime.formatIso(at)}
      )
      ON CONFLICT(projection_name) DO UPDATE SET
        last_sequence = excluded.last_sequence,
        updated_at = excluded.updated_at
    `;

    // Collects anchors whose prompt later rows borrow through promptSequence.
    const readPromptReferences = Effect.fnUntraced(function* (
      afterSequence: number,
      throughSequence: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = new Set<number>();
      for (let cursor = afterSequence; cursor < throughSequence;) {
        const windowEnd = Math.min(cursor + REFERENCE_SCAN_WINDOW, throughSequence);
        const rows = yield* sql<{ readonly prompt_sequence: number }>`
          SELECT ${promptSequence} AS prompt_sequence
          FROM orchestration_events
          WHERE sequence > ${cursor}
            AND sequence <= ${windowEnd}
            AND event_type IN ('subagent.updated', 'turn-item.updated')
            AND ${promptSequence} IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of rows) referenced.add(row.prompt_sequence);
        cursor = windowEnd;
        yield* betweenPages;
      }
      return referenced;
    });

    // One row missing from an index fails the whole page, so delete such a page row by row and keep
    // that row. Repairing the index here would hold the writer for minutes on a large database.
    // Pass sequences newest first: a kept row adds the older anchor it borrows from to `referenced`.
    const deleteEvents = Effect.fnUntraced(function* (
      sequences: ReadonlyArray<number>,
      referenced: Set<number>,
    ) {
      const obsolete = sequences.filter((sequence) => !referenced.has(sequence));
      if (obsolete.length === 0) return 0;
      // The failed statement may already have changed other indexes, so each attempt rolls back.
      const remove = (batch: ReadonlyArray<number>) =>
        sql
          .withTransaction(sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(batch)}`)
          .pipe(Effect.as(batch.length));
      const removeEach = Effect.gen(function* () {
        let deleted = 0;
        for (const sequence of obsolete) {
          if (referenced.has(sequence)) continue;
          deleted += yield* remove([sequence]).pipe(
            Effect.catchIf(isMissingIndexEntry, () =>
              sql<{ readonly prompt_sequence: number | null }>`
                SELECT ${promptSequence} AS prompt_sequence
                FROM orchestration_events WHERE sequence = ${sequence}
              `.pipe(
                Effect.map(([row]) => {
                  if (row && row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
                  return 0;
                }),
              ),
            ),
          );
        }
        yield* Effect.logWarning(
          "Kept history events that a damaged database index cannot delete.",
          { keptEventCount: obsolete.length - deleted },
        );
        return deleted;
      });
      return yield* remove(obsolete).pipe(Effect.catchIf(isMissingIndexEntry, () => removeEach));
    });

    // Each offline phase is one transaction, so retrying only the failed one keeps earlier counts.
    const repairIndexesOnce = <A, E, R>(phase: Effect.Effect<A, E, R>) =>
      phase.pipe(
        Effect.catchIf(isMissingIndexEntry, () =>
          sql`REINDEX orchestration_events`.pipe(Effect.andThen(phase)),
        ),
      );

    const pruneEvents = Effect.fnUntraced(function* (
      throughSequence: number,
      head: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = yield* readPromptReferences(throughSequence, head, betweenPages);
      // Stream heads at or below the boundary are kept, so the anchors they borrow must stay too.
      // Walks streams in descending key order, one index seek per stream landing on its head, so
      // each page stays bounded however long or many the streams are. A later page's seed row is
      // only the cursor: its NULL sequence joins no event.
      let below: { readonly kind: string; readonly stream: string } | undefined;
      while (true) {
        const start = below
          ? sql`SELECT ${below.kind}, ${below.stream}, NULL, 0`
          : sql`
              SELECT aggregate_kind, stream_id, sequence, 1 FROM (
                SELECT aggregate_kind, stream_id, sequence FROM orchestration_events
                ORDER BY aggregate_kind DESC, stream_id DESC, stream_version DESC
                LIMIT 1
              )
            `;
        const heads = yield* sql<{
          readonly aggregate_kind: string;
          readonly stream_id: string;
          readonly prompt_sequence: number | null;
        }>`
          WITH RECURSIVE heads(aggregate_kind, stream_id, sequence, n) AS (
            ${start}
            UNION ALL
            SELECT event.aggregate_kind, event.stream_id, event.sequence, heads.n + 1
            FROM heads
            JOIN orchestration_events AS event ON event.sequence = coalesce(
              (
                SELECT sequence FROM orchestration_events
                WHERE aggregate_kind = heads.aggregate_kind AND stream_id < heads.stream_id
                ORDER BY stream_id DESC, stream_version DESC
                LIMIT 1
              ),
              (
                SELECT sequence FROM orchestration_events
                WHERE aggregate_kind < heads.aggregate_kind
                ORDER BY aggregate_kind DESC, stream_id DESC, stream_version DESC
                LIMIT 1
              )
            )
            WHERE heads.n < ${HEAD_SCAN_STREAMS}
          )
          SELECT
            event.aggregate_kind,
            event.stream_id,
            CASE
              WHEN event.sequence <= ${throughSequence}
                AND event.event_type IN ('subagent.updated', 'turn-item.updated')
              THEN ${promptSequence}
            END AS prompt_sequence
          FROM heads
          JOIN orchestration_events AS event ON event.sequence = heads.sequence
          ORDER BY heads.n
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of heads) {
          if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
        }
        yield* betweenPages;
        const last = heads.at(-1);
        if (last === undefined || heads.length < HEAD_SCAN_STREAMS) break;
        below = { kind: last.aggregate_kind, stream: last.stream_id };
      }
      let referencesThrough = head;
      let deleted = 0;
      let cursor = throughSequence + 1;
      while (cursor > 1) {
        const rows = yield* sql<{ readonly sequence: number; readonly prunable: number }>`
          SELECT
            event.sequence,
            CASE
              WHEN event.application_event_version = 1 THEN 0
              -- The legacy importer treats a thread without thread.created as not yet imported.
              WHEN event.event_type = 'thread.created' THEN 0
              -- Codex usage history reads the selection a run attempt started with.
              WHEN event.event_type = 'run.updated'
                AND ${isRunning} THEN 0
              -- The newest row keeps each stream's high water, stream_version, and snapshot sequence.
              WHEN event.stream_version = (
                SELECT MAX(newer.stream_version) FROM orchestration_events AS newer
                WHERE newer.aggregate_kind = event.aggregate_kind
                  AND newer.stream_id = event.stream_id
              ) THEN 0
              ELSE 1
            END AS prunable
          FROM orchestration_events AS event
          WHERE event.sequence < ${cursor}
          -- Newest first: a row borrowing its prompt goes before the anchor it borrows from.
          ORDER BY event.sequence DESC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const candidates = rows.filter((row) => row.prunable === 1).map((row) => row.sequence);
        // Never hold a transaction or the reader lock across a yield or a rest.
        yield* Effect.yieldNow;
        if (candidates.length > 0) {
          deleted += yield* sql.withTransaction(
            Effect.gen(function* () {
              // Rows appended since the reference scan may borrow a prompt from a candidate.
              const appended = yield* sql<{
                readonly sequence: number;
                readonly prompt_sequence: number | null;
              }>`
                SELECT
                  sequence,
                  CASE
                    WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                    THEN ${promptSequence}
                  END AS prompt_sequence
                FROM orchestration_events
                WHERE sequence > ${referencesThrough}
              `;
              for (const row of appended) {
                if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
                referencesThrough = Math.max(referencesThrough, row.sequence);
              }
              return yield* deleteEvents(candidates, referenced);
            }),
          );
          yield* Effect.yieldNow;
        }
        // Rest after every page, including the last, so the next loop starts a fresh slice.
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? 1;
      }
      return deleted;
    });

    const readChanges = Effect.fnUntraced(function* () {
      const [row] = yield* sql<{ readonly count: number }>`SELECT changes() AS count`;
      return row?.count ?? 0;
    });

    // Offline repair holds exclusive access, so set-based deletes in one transaction skip per-page commits and correlated head lookups.
    const pruneEventsOffline = Effect.fnUntraced(function* (throughSequence: number, head: number) {
      if (throughSequence <= 0) return 0;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE IF NOT EXISTS _prune_stream_heads (sequence INTEGER PRIMARY KEY)`;
            yield* sql`DELETE FROM _prune_stream_heads`;
            yield* sql`
              INSERT OR IGNORE INTO _prune_stream_heads (sequence)
              SELECT MAX(sequence) FROM orchestration_events
              GROUP BY aggregate_kind, stream_id
            `;
            yield* sql`CREATE TEMP TABLE IF NOT EXISTS _prune_keep_sequences (sequence INTEGER PRIMARY KEY)`;
            yield* sql`DELETE FROM _prune_keep_sequences`;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT sequence FROM _prune_stream_heads
            `;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT ${promptSequence}
              FROM _prune_stream_heads AS heads
              JOIN orchestration_events AS event ON event.sequence = heads.sequence
              WHERE heads.sequence <= ${throughSequence}
                AND event.event_type IN ('subagent.updated', 'turn-item.updated')
                AND ${promptSequence} IS NOT NULL
            `;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT ${promptSequence}
              FROM orchestration_events
              WHERE sequence > ${throughSequence}
                AND sequence <= ${head}
                AND event_type IN ('subagent.updated', 'turn-item.updated')
                AND ${promptSequence} IS NOT NULL
            `;
            yield* sql`
              DELETE FROM orchestration_events
              WHERE sequence <= ${throughSequence}
                AND application_event_version <> 1
                AND event_type <> 'thread.created'
                AND NOT (
                  event_type = 'run.updated'
                  AND ${isRunning}
                )
                AND NOT EXISTS (
                  SELECT 1 FROM _prune_keep_sequences AS keep
                  WHERE keep.sequence = orchestration_events.sequence
                )
            `;
            return yield* readChanges();
          }),
        )
        .pipe(
          Effect.ensuring(
            sql`DROP TABLE IF EXISTS _prune_keep_sequences`.pipe(
              Effect.andThen(sql`DROP TABLE IF EXISTS _prune_stream_heads`),
              Effect.ignore,
            ),
          ),
        );
    });

    // Imported legacy threads are served from v2 rows; their v1 events and receipts have no reader.
    const pruneImportedLegacyHistory = Effect.fnUntraced(function* (
      throughSequence: number,
      throughReceiptRowId: number,
      betweenPages: Effect.Effect<void>,
    ) {
      let deletedEventCount = 0;
      let deletedReceiptCount = 0;
      let legacyReceiptsThrough = 0;
      for (let cursor = 0; ;) {
        const rows = yield* sql<{ readonly sequence: number; readonly imported: number }>`
          SELECT
            event.sequence,
            event.aggregate_kind = 'thread' AND EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = event.stream_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AS imported
          FROM orchestration_events AS event
            INDEXED BY idx_orchestration_events_application_sequence
          WHERE event.application_event_version = 1
            AND event.sequence > ${cursor}
            AND event.sequence <= ${throughSequence}
          ORDER BY event.sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.sequence);
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          deletedEventCount += yield* deleteEvents(obsolete, new Set());
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? cursor;
      }
      for (let cursor = 0; ;) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly command_id: string;
          readonly imported: number;
        }>`
          SELECT
            receipt.rowid AS row_id,
            receipt.command_id,
            EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = receipt.aggregate_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AS imported
          FROM orchestration_command_receipts AS receipt
          WHERE receipt.command_type = 'legacy'
            AND receipt.aggregate_kind = 'thread'
            AND receipt.rowid > ${cursor}
            AND receipt.rowid <= ${throughReceiptRowId}
          ORDER BY receipt.rowid ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.command_id);
        for (const row of rows) {
          if (row.imported === 0) legacyReceiptsThrough = row.row_id;
        }
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id IN ${sql.in(obsolete)}`;
          deletedReceiptCount += obsolete.length;
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.row_id ?? cursor;
      }
      return { deletedEventCount, deletedReceiptCount, legacyReceiptsThrough };
    });

    const pruneImportedLegacyHistoryOffline = Effect.fnUntraced(function* (
      throughSequence: number,
      throughReceiptRowId: number,
    ) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            DELETE FROM orchestration_events
            WHERE application_event_version = 1
              AND sequence <= ${throughSequence}
              AND aggregate_kind = 'thread'
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
                WHERE legacy_import.thread_id = orchestration_events.stream_id
                  AND legacy_import.transcript_imported_at IS NOT NULL
              )
          `;
          const deletedEventCount = yield* readChanges();
          if (throughReceiptRowId <= 0) {
            return { deletedEventCount, deletedReceiptCount: 0, legacyReceiptsThrough: 0 };
          }
          yield* sql`
            DELETE FROM orchestration_command_receipts
            WHERE rowid <= ${throughReceiptRowId}
              AND command_type = 'legacy'
              AND aggregate_kind = 'thread'
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
                WHERE legacy_import.thread_id = orchestration_command_receipts.aggregate_id
                  AND legacy_import.transcript_imported_at IS NOT NULL
              )
          `;
          const deletedReceiptCount = yield* readChanges();
          const [remaining] = yield* sql<{ readonly row_id: number }>`
            SELECT COALESCE(MAX(receipt.rowid), 0) AS row_id
            FROM orchestration_command_receipts AS receipt
            WHERE receipt.rowid <= ${throughReceiptRowId}
              AND receipt.command_type = 'legacy'
              AND receipt.aggregate_kind = 'thread'
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
                WHERE legacy_import.thread_id = receipt.aggregate_id
                  AND legacy_import.transcript_imported_at IS NOT NULL
              )
          `;
          return {
            deletedEventCount,
            deletedReceiptCount,
            legacyReceiptsThrough: remaining?.row_id ?? 0,
          };
        }),
      );
    });

    // A run fork shows its source's history without copying it, through any chain of forks, and a
    // pending merge-back still reads its source. Such a deleted thread keeps its content until
    // every live thread that shows it is deleted too.
    const purgeableThreads = (deletedThreadId: ThreadId | undefined) =>
      sql<{
        readonly thread_id: string;
      }>`
      WITH RECURSIVE ${shownThreads(sql)},
      candidate(thread_id) AS (${
        deletedThreadId === undefined
          ? sql`SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL`
          : // Deleting a fork can release the deleted sources it was the last to show.
            sql`
              SELECT ${deletedThreadId}
              UNION
              SELECT CASE WHEN json_valid(fork.payload_json)
                THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END
              FROM candidate
              JOIN orchestration_v2_projection_threads AS fork
                ON fork.thread_id = candidate.thread_id
              WHERE (CASE WHEN json_valid(fork.payload_json)
                THEN json_extract(fork.payload_json, '$.forkedFrom.type') END) = 'run'
            `
      })
      SELECT thread.thread_id
      FROM candidate
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = candidate.thread_id
      WHERE thread.deleted_at IS NOT NULL
        -- A damaged thread row has no valid tombstone to leave, so its thread stays as it is.
        AND json_valid(thread.payload_json)
        AND thread.thread_id NOT IN (SELECT thread_id FROM shown WHERE thread_id IS NOT NULL)
        -- Earlier effects still read the thread; a later purge or sweep takes it.
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.thread_id = thread.thread_id
            AND effect.status IN ('pending', 'running')
            -- Title generation has its own lane and needs nothing the purge removes.
            AND effect.effect_type NOT IN ('thread-content.purge', 'thread-title.generate')
        )
        -- A live parent settles its delegated task from this child's runs.
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
          WHERE task.child_thread_id = thread.thread_id
            AND task.status IN ('idle', 'pending', 'running', 'waiting')
            AND parent.deleted_at IS NULL
        )
        -- The delete's own purge always runs; the sweep only takes threads with something left.
        AND ${
          deletedThreadId !== undefined
            ? sql`1 = 1`
            : sql.or([
                sql`thread.title <> ${DELETED_THREAD_TITLE}`,
                // A thread renamed to the placeholder still has its first title in thread.created.
                sql`EXISTS (
            SELECT 1 FROM orchestration_events
              INDEXED BY idx_orchestration_events_agent_stream_sequence
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = thread.thread_id
              AND event_type IN ('thread.created', 'thread.deleted')
              AND CASE WHEN json_valid(payload_json)
                THEN json_extract(payload_json, '$.title') IS NOT ${DELETED_THREAD_TITLE} END
          )`,
                sql`(CASE WHEN json_valid(thread.payload_json)
                  THEN json_type(thread.payload_json, '$.guestShare') END) IS NOT NULL`,
                // An interrupted pass leaves events the purge does not keep.
                sql`EXISTS (
                  SELECT 1 FROM orchestration_events
                    INDEXED BY idx_orchestration_events_agent_stream_sequence
                  WHERE application_event_version = 2
                    AND aggregate_kind = 'thread'
                    AND stream_id = thread.thread_id
                    AND event_type NOT IN ('thread.created', 'thread.deleted')
                    AND NOT (
                      event_type = 'run.updated'
                      AND ${isRunning}
                    )
                )`,
                // The purge deletes settled requests and clears a failed one's error.
                sql`EXISTS (
                  SELECT 1 FROM orchestration_v2_effect_outbox AS effect
                  WHERE effect.thread_id = thread.thread_id
                    AND effect.effect_type <> 'thread-content.purge'
                    AND (
                      effect.status IN ('succeeded', 'cancelled')
                      OR (effect.status = 'failed' AND effect.last_error IS NOT NULL)
                    )
                )`,
                ...DELETED_THREAD_CONTENT_TABLES.map(
                  (table) =>
                    sql`EXISTS (SELECT 1 FROM ${sql(table)} WHERE thread_id = thread.thread_id)`,
                ),
              ])
        }
    `.pipe(NodeSqliteClient.readOnly);

    const purgeThreads = Effect.fnUntraced(function* (
      deletedThreadId: ThreadId | undefined,
      betweenPages: Effect.Effect<void>,
    ) {
      const threads = yield* purgeableThreads(deletedThreadId);
      const now = DateTime.formatIso(yield* DateTime.now);
      const hasTurnBlobs = yield* TurnBlobStore.hasTurnBlobSchema(sql);
      let purged = 0;
      // Each statement commits on its own, so a huge thread never holds the writer for long.
      const drain = Effect.fnUntraced(function* (
        deleteBatch: Effect.Effect<
          ReadonlyArray<unknown>,
          SqlError.SqlError | TurnBlobStore.TurnBlobStoreError
        >,
      ) {
        for (;;) {
          const rows = yield* deleteBatch;
          purged += rows.length;
          yield* Effect.yieldNow;
          yield* betweenPages;
          if (rows.length < PURGE_BATCH_SIZE) return;
        }
      });
      for (const { thread_id: threadId } of threads) {
        // A re-import restores a deleted thread in one transaction, and each statement here
        // commits on its own, so each checks again that the thread is still deleted.
        const stillDeleted = sql`EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL
        )`;
        const tombstone = sql`(
          SELECT json_remove(json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}), '$.guestShare')
          FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
        )`;
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = json_remove(
            json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}),
            '$.guestShare'
          )
          WHERE application_event_version = 2
            AND aggregate_kind = 'thread'
            AND stream_id = ${threadId}
            AND event_type IN ('thread.created', 'thread.deleted')
            AND json_valid(payload_json)
            AND ${stillDeleted}
        `;
        // The head row only holds the stream's position, so any other head becomes the tombstone.
        // First, so the head never borrows a prompt from an anchor already deleted below.
        yield* sql`
          UPDATE orchestration_events
          SET event_type = 'thread.deleted', payload_json = ${tombstone}, metadata_json = '{}'
          WHERE sequence = (
              SELECT MAX(sequence) FROM orchestration_events
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
            )
            AND event_type NOT IN ('thread.created', 'thread.deleted')
            AND NOT (
              event_type = 'run.updated' AND ${isRunning}
            )
            AND ${stillDeleted}
        `;
        // Before the turn items, so a purge interrupted here still finds the thread and returns.
        if (hasTurnBlobs) {
          yield* drain(
            sql
              .withTransaction(
                Effect.gen(function* () {
                  const released = yield* sql<{ readonly blob_key: string }>`
                    DELETE FROM orchestration_v2_turn_item_blobs
                    WHERE rowid IN (
                      SELECT rowid FROM orchestration_v2_turn_item_blobs
                      WHERE thread_id = ${threadId} LIMIT ${PURGE_BATCH_SIZE}
                    )
                      AND ${stillDeleted}
                    RETURNING blob_key
                  `;
                  yield* turnBlobs.release(released.map((row) => row.blob_key));
                  return released;
                }),
              )
              .pipe(Effect.tap(() => turnBlobs.sweep(sql))),
          );
        }
        for (const table of DELETED_THREAD_CONTENT_TABLES) {
          yield* drain(sql`
            DELETE FROM ${sql(table)}
            WHERE rowid IN (
              SELECT rowid FROM ${sql(table)} WHERE thread_id = ${threadId} LIMIT ${PURGE_BATCH_SIZE}
            )
              AND ${stillDeleted}
            RETURNING 1 AS purged
          `);
        }
        // Keep only what the pruner keeps for any stream: replay still delivers the deletion.
        const referenced = new Set<number>();
        for (let cursor = Number.MAX_SAFE_INTEGER; ;) {
          const page = yield* sql.withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<{ readonly sequence: number }>`
                SELECT sequence FROM orchestration_events
                  INDEXED BY idx_orchestration_events_agent_stream_sequence
                WHERE application_event_version = 2
                  AND aggregate_kind = 'thread'
                  AND stream_id = ${threadId}
                  AND event_type NOT IN ('thread.created', 'thread.deleted')
                  AND NOT (
                    event_type = 'run.updated' AND ${isRunning}
                  )
                  AND sequence < ${cursor}
                  AND sequence < (
                    SELECT MAX(sequence) FROM orchestration_events
                    WHERE application_event_version = 2
                      AND aggregate_kind = 'thread'
                      AND stream_id = ${threadId}
                  )
                  AND ${stillDeleted}
                ORDER BY sequence DESC
                LIMIT ${PURGE_BATCH_SIZE}
              `;
              const sequences = rows.map((row) => row.sequence);
              return { sequences, deleted: yield* deleteEvents(sequences, referenced) };
            }),
          );
          purged += page.deleted;
          yield* Effect.yieldNow;
          yield* betweenPages;
          if (page.sequences.length < PURGE_BATCH_SIZE) break;
          cursor = page.sequences.at(-1) ?? 0;
        }
        // Settled requests can hold answers, feedback, and titles. A failed one stays as the
        // marker that keeps a deleted thread's worktree, so only its text goes.
        yield* sql`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId} AND status IN ('succeeded', 'cancelled')
            AND ${stillDeleted}
        `;
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET payload_json = CASE
            WHEN NOT json_valid(payload_json) THEN payload_json
            WHEN json_type(payload_json, '$.title') = 'text'
              THEN json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE})
            ELSE json_remove(payload_json, '$.feedback', '$.answers')
          END,
            last_error = NULL
          WHERE thread_id = ${threadId} AND status = 'failed' AND ${stillDeleted}
        `;
        yield* sql`
          DELETE FROM orchestration_v2_projection_metadata
          WHERE projection_name = ${expiredOutputMark(threadId)} AND ${stillDeleted}
        `;
        // Its v1 events then go with the imported-history prune, and no import refills it.
        yield* sql`
          UPDATE orchestration_v2_legacy_imports
          SET transcript_imported_at = ${now}
          WHERE thread_id = ${threadId} AND transcript_imported_at IS NULL AND ${stillDeleted}
        `;
        // Last, because the new title is what marks the purge as done.
        yield* sql`
          UPDATE projection_threads SET title = ${DELETED_THREAD_TITLE}
          WHERE thread_id = ${threadId} AND ${stillDeleted}
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET title = ${DELETED_THREAD_TITLE}, payload_json = ${tombstone}
          WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL
        `;
      }
      return purged;
    });

    const purgeThreadsOffline = Effect.fnUntraced(function* () {
      const threads = yield* purgeableThreads(undefined);
      if (threads.length === 0) return 0;
      const now = DateTime.formatIso(yield* DateTime.now);
      const hasTurnBlobs = yield* TurnBlobStore.hasTurnBlobSchema(sql);
      const purged = yield* sql.withTransaction(
        Effect.gen(function* () {
          let purged = 0;
          for (const { thread_id: threadId } of threads) {
            if (hasTurnBlobs) {
              const released = yield* sql<{ readonly blob_key: string }>`
                DELETE FROM orchestration_v2_turn_item_blobs WHERE thread_id = ${threadId}
                RETURNING blob_key
              `;
              yield* turnBlobs.release(released.map((row) => row.blob_key));
            }
            const tombstone = sql`(
              SELECT json_remove(json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}), '$.guestShare')
              FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
            )`;
            yield* sql`
              UPDATE orchestration_events
              SET payload_json = json_remove(
                json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}),
                '$.guestShare'
              )
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
                AND event_type IN ('thread.created', 'thread.deleted')
                AND json_valid(payload_json)
            `;
            yield* sql`
              UPDATE orchestration_events
              SET event_type = 'thread.deleted', payload_json = ${tombstone}, metadata_json = '{}'
              WHERE sequence = (
                  SELECT MAX(sequence) FROM orchestration_events
                  WHERE application_event_version = 2
                    AND aggregate_kind = 'thread'
                    AND stream_id = ${threadId}
                )
                AND event_type NOT IN ('thread.created', 'thread.deleted')
                AND NOT (
                  event_type = 'run.updated' AND ${isRunning}
                )
            `;
            for (const table of DELETED_THREAD_CONTENT_TABLES) {
              yield* sql`DELETE FROM ${sql(table)} WHERE thread_id = ${threadId}`;
              purged += yield* readChanges();
            }
            yield* sql`
              DELETE FROM orchestration_events
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
                AND event_type NOT IN ('thread.created', 'thread.deleted')
                AND NOT (
                  event_type = 'run.updated' AND ${isRunning}
                )
                AND sequence < (
                  SELECT MAX(sequence) FROM orchestration_events
                  WHERE application_event_version = 2
                    AND aggregate_kind = 'thread'
                    AND stream_id = ${threadId}
                )
            `;
            purged += yield* readChanges();
            yield* sql`
              DELETE FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${threadId} AND status IN ('succeeded', 'cancelled')
            `;
            yield* sql`
              UPDATE orchestration_v2_effect_outbox
              SET payload_json = CASE
                WHEN NOT json_valid(payload_json) THEN payload_json
                WHEN json_type(payload_json, '$.title') = 'text'
                  THEN json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE})
                ELSE json_remove(payload_json, '$.feedback', '$.answers')
              END,
                last_error = NULL
              WHERE thread_id = ${threadId} AND status = 'failed'
            `;
            yield* sql`
              DELETE FROM orchestration_v2_projection_metadata
              WHERE projection_name = ${expiredOutputMark(threadId)}
            `;
            yield* sql`
              UPDATE orchestration_v2_legacy_imports
              SET transcript_imported_at = ${now}
              WHERE thread_id = ${threadId} AND transcript_imported_at IS NULL
            `;
            yield* sql`
              UPDATE projection_threads SET title = ${DELETED_THREAD_TITLE}
              WHERE thread_id = ${threadId}
            `;
            yield* sql`
              UPDATE orchestration_v2_projection_threads
              SET title = ${DELETED_THREAD_TITLE}, payload_json = ${tombstone}
              WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL
            `;
          }
          return purged;
        }),
      );
      if (hasTurnBlobs) yield* turnBlobs.sweep(sql);
      return purged;
    });

    const purgeDeletedThread: ProjectionMaintenanceV2Shape["purgeDeletedThread"] = (threadId) =>
      purgeThreads(threadId, Effect.void).pipe(
        Effect.withSpan("ProjectionMaintenance.purgeDeletedThread"),
        Effect.mapError(
          (cause) => new ProjectionMaintenanceError({ operation: "purge deleted thread", cause }),
        ),
      );

    // Moves the bodies of rows stored before turn blobs existed, so an old database shrinks a
    // pass at a time instead of stalling startup.
    const backfillTurnBlobs = Effect.fnUntraced(function* (
      policy: TurnBlobStore.TurnBlobPolicy,
      now: DateTime.Utc,
      betweenPages: Effect.Effect<void>,
    ) {
      const bounds = yield* sql<{ readonly through: number; readonly end: number }>`
        SELECT
          COALESCE((
            SELECT last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name = ${TURN_BLOB_BACKFILL_THROUGH}
          ), 0) AS through,
          COALESCE((SELECT MAX(rowid) FROM orchestration_v2_projection_turn_items), 0) AS end
      `.pipe(NodeSqliteClient.readOnly);
      const end = bounds[0]?.end ?? 0;
      let offloaded = 0;
      for (let cursor = bounds[0]?.through ?? 0; cursor < end;) {
        const windowEnd = Math.min(cursor + REFERENCE_SCAN_WINDOW, end);
        const candidates = yield* sql<{ readonly row_id: number }>`
          SELECT rowid AS row_id FROM orchestration_v2_projection_turn_items
          WHERE rowid > ${cursor} AND rowid <= ${windowEnd}
            AND blob_refs_json IS NULL
            AND type IN ('command_execution', 'file_change', 'dynamic_tool', 'subagent')
            AND octet_length(payload_json) > ${policy.thresholdBytes}
        `.pipe(NodeSqliteClient.readOnly);
        yield* Effect.yieldNow;
        for (let start = 0; start < candidates.length; start += TURN_BLOB_BACKFILL_BATCH_SIZE) {
          const rowIds = candidates
            .slice(start, start + TURN_BLOB_BACKFILL_BATCH_SIZE)
            .map((row) => row.row_id);
          offloaded += yield* sql.withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<{
                readonly turn_item_id: string;
                readonly thread_id: string;
                readonly updated_at: string;
                readonly payload_json: string;
              }>`
                SELECT turn_item_id, thread_id, updated_at, payload_json
                FROM orchestration_v2_projection_turn_items
                WHERE rowid IN ${sql.in(rowIds)} AND blob_refs_json IS NULL
              `;
              let moved = 0;
              for (const row of rows) {
                const item = yield* decodeTurnItemPayload(row.payload_json).pipe(Effect.option);
                // Readers fail on such a row too; it waits for a projection rebuild.
                if (item._tag === "None") continue;
                const stored = yield* ProjectionStore.storedTurnItem(item.value, turnBlobs);
                if (stored.refsJson === null) continue;
                yield* turnBlobs.write(stored.blobs);
                yield* sql`
                  UPDATE orchestration_v2_projection_turn_items
                  SET payload_json = ${stored.payloadJson}, blob_refs_json = ${stored.refsJson}
                  WHERE turn_item_id = ${row.turn_item_id}
                `;
                yield* TurnBlobStore.recordTurnItemBlobs(sql, turnBlobs, {
                  turnItemId: row.turn_item_id,
                  threadId: row.thread_id,
                  updatedAt: row.updated_at,
                  refsJson: stored.refsJson,
                });
                moved++;
              }
              return moved;
            }),
          );
          yield* turnBlobs.sweep(sql);
          yield* Effect.yieldNow;
          yield* betweenPages;
        }
        cursor = windowEnd;
        yield* writeMetadata(TURN_BLOB_BACKFILL_THROUGH, cursor, now);
        yield* betweenPages;
      }
      return offloaded;
    });

    // A pinned thread or a live run keeps every body it shows, including what it shows from the
    // sources of its run forks and pending merge-backs, as purgeableThreads walks them. A run fork
    // shows only the source runs in its membership, as the projection reads it; a NULL
    // membership keeps the whole thread.
    const retainedThreads = sql`
      retained(thread_id, run_ids_json) AS (
        SELECT thread_id, NULL FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND json_extract(payload_json, '$.pinnedAt') IS NOT NULL
        UNION
        SELECT thread_id, NULL FROM orchestration_v2_projection_runs
        WHERE status IN ('preparing', 'starting', 'running', 'waiting')
        UNION
        SELECT transfer.source_thread_id, NULL
        FROM retained
        JOIN orchestration_v2_projection_context_transfers AS transfer
          ON transfer.target_thread_id = retained.thread_id
        WHERE transfer.type = 'merge_back' AND transfer.status = 'pending'
        UNION
        SELECT json_extract(fork.payload_json, '$.forkedFrom.threadId'),
          ${ProjectionStore.forkMembershipJson(sql, sql`fork`)}
        FROM retained
        JOIN orchestration_v2_projection_threads AS fork ON fork.thread_id = retained.thread_id
        WHERE json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
      )
    `;
    // Rows without a run, or whose run is gone, stay with any retained thread.
    const isExpirable = (blob: Statement.Fragment) => sql`NOT EXISTS (
      SELECT 1 FROM retained
      WHERE retained.thread_id = ${blob}.thread_id
        AND (
          retained.run_ids_json IS NULL
          OR NOT EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_turn_items AS item
            JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
            WHERE item.turn_item_id = ${blob}.turn_item_id
          )
          OR EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_turn_items AS item
            JOIN json_each(retained.run_ids_json) AS member ON member.value = item.run_id
            WHERE item.turn_item_id = ${blob}.turn_item_id
          )
        )
    )`;
    // An expired field becomes its expiry notice inside payload_json, so no read reaches a file
    // that another item may still hold under the same content key.
    const expireTurnBlobs = Effect.fnUntraced(function* (
      policy: TurnBlobStore.TurnBlobPolicy,
      now: DateTime.Utc,
      betweenPages: Effect.Effect<void>,
    ) {
      const cutoff = DateTime.formatIso(
        DateTime.makeUnsafe(DateTime.toEpochMillis(now) - policy.ttlMs),
      );
      let expired = 0;
      let afterUpdatedAt = "";
      let afterRowId = 0;
      for (;;) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly updated_at: string;
          readonly expirable: number;
        }>`
          WITH RECURSIVE ${retainedThreads}
          SELECT blob.rowid AS row_id, blob.updated_at, ${isExpirable(sql`blob`)} AS expirable
          FROM orchestration_v2_turn_item_blobs AS blob
            INDEXED BY orchestration_v2_turn_item_blobs_updated_at_idx
          WHERE blob.updated_at < ${cutoff}
            AND (blob.updated_at, blob.rowid) > (${afterUpdatedAt}, ${afterRowId})
          ORDER BY blob.updated_at ASC, blob.rowid ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const candidates = rows.filter((row) => row.expirable === 1).map((row) => row.row_id);
        yield* Effect.yieldNow;
        if (candidates.length > 0) {
          expired += yield* sql
            .withTransaction(
              Effect.gen(function* () {
                // A blob refreshed, pinned, or put back to work since the read stays.
                const released = yield* sql<{
                  readonly turn_item_id: string;
                  readonly field_name: string;
                  readonly blob_key: string;
                }>`
                  WITH RECURSIVE ${retainedThreads}
                  DELETE FROM orchestration_v2_turn_item_blobs AS blob
                  WHERE blob.rowid IN ${sql.in(candidates)}
                    AND blob.updated_at < ${cutoff}
                    AND ${isExpirable(sql`blob`)}
                  RETURNING turn_item_id, field_name, blob_key
                `;
                const fieldsByItem = Map.groupBy(released, (row) => row.turn_item_id);
                const items =
                  fieldsByItem.size === 0
                    ? []
                    : yield* sql<{
                        readonly turn_item_id: string;
                        readonly payload_json: string;
                        readonly blob_refs_json: string | null;
                      }>`
                        SELECT turn_item_id, payload_json, blob_refs_json
                        FROM orchestration_v2_projection_turn_items
                        WHERE turn_item_id IN ${sql.in([...fieldsByItem.keys()])}
                      `;
                for (const row of items) {
                  const refsJson = row.blob_refs_json;
                  if (refsJson === null) continue;
                  const fields = new Set(
                    fieldsByItem.get(row.turn_item_id)?.map((blob) => blob.field_name),
                  );
                  const next = yield* decodeTurnItemPayload(row.payload_json).pipe(
                    Effect.flatMap((item) => turnBlobs.expire(item, refsJson, fields)),
                    Effect.flatMap((expired) =>
                      Effect.map(encodeTurnItemPayload(expired.item), (payloadJson) => ({
                        payloadJson,
                        refsJson: expired.refsJson,
                      })),
                    ),
                    Effect.option,
                  );
                  // Readers fail on such a row too; it waits for a projection rebuild.
                  if (next._tag === "None") continue;
                  yield* sql`
                    UPDATE orchestration_v2_projection_turn_items
                    SET payload_json = ${next.value.payloadJson}, blob_refs_json = ${next.value.refsJson}
                    WHERE turn_item_id = ${row.turn_item_id}
                  `;
                }
                yield* turnBlobs.release(released.map((row) => row.blob_key));
                return released.length;
              }),
            )
            .pipe(Effect.tap(() => turnBlobs.sweep(sql)));
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        const last = rows.at(-1);
        if (last === undefined || rows.length < PAGE_SIZE) break;
        afterUpdatedAt = last.updated_at;
        afterRowId = last.row_id;
      }
      return expired;
    });

    // A pass prunes through the mark the previous pass left once that mark is a day old, so
    // at least RETAINED_EVENT_HISTORY of events always remains. Receipts stay for idempotency.
    const pruneEventStore = Effect.fn("ProjectionMaintenance.pruneEventStore")(
      function* (
        betweenPages: Effect.Effect<void> = Effect.void,
        options?: { readonly offline?: boolean },
      ) {
        const offline = options?.offline === true;
        const now = yield* DateTime.now;
        const metadata = yield* sql<MetadataRow>`
          SELECT projection_name, last_sequence, updated_at
          FROM orchestration_v2_projection_metadata
          WHERE projection_name IN (
            'thread-projections', ${EVENT_LOG_PRUNE_MARK}, ${EVENT_LOG_PRUNED_THROUGH},
            ${LEGACY_RECEIPTS_THROUGH}
          )
        `.pipe(NodeSqliteClient.readOnly);
        const read = (name: string) => metadata.find((row) => row.projection_name === name);
        const projected = read("thread-projections")?.last_sequence ?? 0;
        const mark = read(EVENT_LOG_PRUNE_MARK);
        const prunedThrough = read(EVENT_LOG_PRUNED_THROUGH)?.last_sequence ?? 0;
        // Fixed bounds: foreground commits during the pass wait for the next one.
        const bounds = yield* sql<{ readonly sequence: number; readonly receipt_row_id: number }>`
          SELECT
            COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0) AS sequence,
            COALESCE((SELECT MAX(rowid) FROM orchestration_command_receipts), 0) AS receipt_row_id
        `.pipe(NodeSqliteClient.readOnly);
        const head = bounds[0]?.sequence ?? 0;

        let deletedEventCount = 0;
        const markIsDue =
          mark !== undefined &&
          DateTime.toEpochMillis(now) - Date.parse(mark.updated_at) >=
            Duration.toMillis(RETAINED_EVENT_HISTORY);
        if (mark !== undefined && markIsDue) {
          const throughSequence = Math.max(Math.min(mark.last_sequence, projected), prunedThrough);
          if (throughSequence > prunedThrough) {
            // Publish the boundary first so resuming clients take a snapshot, never a partial replay.
            yield* writeMetadata(EVENT_LOG_PRUNED_THROUGH, throughSequence, now);
          }
          deletedEventCount += offline
            ? yield* repairIndexesOnce(pruneEventsOffline(throughSequence, head))
            : yield* pruneEvents(throughSequence, head, betweenPages);
        }
        if (mark === undefined || markIsDue) yield* writeMetadata(EVENT_LOG_PRUNE_MARK, head, now);

        // Catches threads deleted before purging existed, and any purge a crash interrupted.
        // It runs first so the legacy prune below takes the v1 events of threads it marks.
        const purgedRowCount = offline
          ? yield* repairIndexesOnce(purgeThreadsOffline())
          : yield* purgeThreads(undefined, betweenPages);
        // An offline repair can open a database from before turn blobs existed.
        const blobPolicy =
          turnBlobs.policy !== undefined && (yield* TurnBlobStore.hasTurnBlobSchema(sql))
            ? turnBlobs.policy
            : undefined;
        const offloadedTurnItemCount =
          blobPolicy === undefined ? 0 : yield* backfillTurnBlobs(blobPolicy, now, betweenPages);
        const expiredTurnBlobCount =
          blobPolicy === undefined ? 0 : yield* expireTurnBlobs(blobPolicy, now, betweenPages);
        const orphanTurnBlobCount =
          blobPolicy === undefined ? 0 : yield* turnBlobs.collectOrphans(sql);

        const receiptRowId = bounds[0]?.receipt_row_id ?? 0;
        const legacyReceiptsThrough = read(LEGACY_RECEIPTS_THROUGH)?.last_sequence;
        const throughReceiptRowId = Math.min(receiptRowId, legacyReceiptsThrough ?? receiptRowId);
        const legacy = offline
          ? yield* repairIndexesOnce(pruneImportedLegacyHistoryOffline(head, throughReceiptRowId))
          : yield* pruneImportedLegacyHistory(head, throughReceiptRowId, betweenPages);
        deletedEventCount += legacy.deletedEventCount;
        if (legacy.legacyReceiptsThrough !== legacyReceiptsThrough) {
          yield* writeMetadata(LEGACY_RECEIPTS_THROUGH, legacy.legacyReceiptsThrough, now);
        }

        const freelistRows = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
        const pageSizeRows = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
        const reclaimableBytes =
          (freelistRows[0]?.freelist_count ?? 0) * (pageSizeRows[0]?.page_size ?? 0);

        return {
          deletedEventCount,
          deletedReceiptCount: legacy.deletedReceiptCount,
          purgedRowCount,
          offloadedTurnItemCount,
          expiredTurnBlobCount,
          orphanTurnBlobCount,
          reclaimableBytes,
        };
      },
      Effect.mapError(
        (cause) => new ProjectionMaintenanceError({ operation: "prune event store", cause }),
      ),
    );

    const steps = makeStepRetention(sql);
    const pruneSteps = Effect.fn("ProjectionMaintenance.pruneSteps")(
      function* ({
        betweenPages = Effect.void,
      }: {
        readonly betweenPages?: Effect.Effect<void>;
      } = {}) {
        const now = yield* DateTime.now;
        return {
          deletedStepCount: yield* steps.deleteIdleSteps(now, betweenPages),
          expiredOutputCount: yield* steps.expireCompactedOutput(now, betweenPages),
          deletedNodeCount: yield* steps.deleteStepNodes(betweenPages),
        };
      },
      Effect.mapError(
        (cause) => new ProjectionMaintenanceError({ operation: "prune steps", cause }),
      ),
    );

    return ProjectionMaintenanceV2.of({ pruneEventStore, purgeDeletedThread, pruneSteps });
  }),
);
