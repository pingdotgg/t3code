import { OrchestrationV2TurnItemJson, type ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  EVENT_LOG_PRUNE_MARK,
  EVENT_LOG_PRUNED_THROUGH,
} from "../persistence/OrchestrationEventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  COLD_REASONING_TRIGGER_BYTES,
  COLD_TURN_ITEM_TRIGGER_BYTES,
  compactTurnItemForColdStorage,
  hasInlineToolOutputImage,
  isPreservedRichDynamicToolItem,
} from "./WireProjection.ts";

export class ProjectionMaintenanceError extends Schema.TaggedError<
  ProjectionMaintenanceError,
  { readonly brand: unique symbol }
>()("ProjectionMaintenanceError", {
  operation: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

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
      readonly compactedTurnItemCount?: number;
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
}

export class ProjectionMaintenanceV2 extends Context.Service<
  ProjectionMaintenanceV2,
  ProjectionMaintenanceV2Shape
>()("t3/orchestration-v2/ProjectionMaintenance/ProjectionMaintenanceV2") {}

// Reconnect replay and command-id retries read this tail; older cursors resync from a snapshot.
const RETAINED_EVENT_HISTORY = Duration.days(1);
// Under sustained heavy write volume, prune earlier once the mark has aged past 2 hours so a single
// busy day cannot pile up hundreds of megabytes of obsolete event snapshots before 24h elapses.
const PRESSURE_RETAINED_EVENT_HISTORY = Duration.hours(2);
export const EVENT_LOG_PRESSURE_BYTES = 128 * 1024 * 1024;
const COLD_THREAD_MIN_AGE = Duration.days(7);
const COLD_ARCHIVED_THREAD_MIN_AGE = Duration.days(1);
const COLD_TURN_ITEM_MIN_BYTES = COLD_TURN_ITEM_TRIGGER_BYTES;
// Spent pairing credentials have no reader left; a day keeps recent retries and approvals legible.
const AUTH_PAIRING_LINK_RETENTION = Duration.days(1);
// Incremental vacuum returns free pages without rewriting the whole file the way VACUUM does.
const RECLAIMABLE_VACUUM_THRESHOLD_BYTES = 64 * 1024 * 1024;
// Small pages bound work on the reader worker and synchronous fallback.
const PAGE_SIZE = 50;
// Prompt references use the partial index idx_orchestration_events_prompt_sequence, so wide
// sequence windows scan only the tiny subset of rows carrying promptSequence.
const REFERENCE_SCAN_WINDOW = 25_000;
const PAYLOAD_MEASURE_SCAN_WINDOW = 1000;
// Bounds how long one purge statement holds the writer: on a real database a 500-row batch of
// turn items took about 400 ms, index and count-trigger work included.
const PURGE_BATCH_SIZE = 50;
// Only oversized payloads cross the worker boundary, so 100 small rows stay cheap per page.
const COLD_COMPACT_BATCH_SIZE = 100;
// Keep the last two inline screenshots per cold thread so recent visual context stays intact.
const COLD_PRESERVED_IMAGE_ITEMS_PER_THREAD = 2;
const COLD_IMAGE_SCAN_BATCH_SIZE = 10;
// Only the v2 migration made legacy receipts, so every later receipt has a higher rowid. This
// holds the newest legacy thread receipt a pass left, and later passes read no further.
const LEGACY_RECEIPTS_THROUGH = "legacy-receipts-through";
const COLD_COMPACTION_THROUGH = "cold-turn-item-compaction-through";
const COLD_COMPACTION_VERSION = 1;
// Titles default to the first message, so a tombstone cannot keep the real one.
export const DELETED_THREAD_TITLE = "Deleted thread";

const decodeTurnItemJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);
const encodeTurnItemJson = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));

/** `auto_vacuum = 2` is incremental mode, where free pages can be returned without a full rewrite. */
export function shouldReclaimFreelistPages(input: {
  readonly autoVacuum: number;
  readonly reclaimableBytes: number;
}): boolean {
  return input.autoVacuum === 2 && input.reclaimableBytes >= RECLAIMABLE_VACUUM_THRESHOLD_BYTES;
}

export function isEventLogMarkDue(input: {
  readonly markAgeMs: number;
  readonly markedPayloadBytes: number;
}): boolean {
  if (input.markAgeMs >= Duration.toMillis(RETAINED_EVENT_HISTORY)) {
    return true;
  }
  return (
    input.markAgeMs >= Duration.toMillis(PRESSURE_RETAINED_EVENT_HISTORY) &&
    input.markedPayloadBytes >= EVENT_LOG_PRESSURE_BYTES
  );
}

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
  readonly schema_version: number;
  readonly last_sequence: number;
  readonly updated_at: string;
};

export const layer: Layer.Layer<ProjectionMaintenanceV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionMaintenanceV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const writeMetadata = (
      name: string,
      sequence: number,
      at: DateTime.Utc,
      schemaVersion = ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
    ) => sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      )
      VALUES (
        ${name},
        ${schemaVersion},
        ${sequence},
        ${DateTime.formatIso(at)}
      )
      ON CONFLICT(projection_name) DO UPDATE SET
        schema_version = excluded.schema_version,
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
        // Predicate and projection match idx_orchestration_events_prompt_sequence.
        const rows = yield* sql<{ readonly prompt_sequence: number }>`
          SELECT
            CASE
              WHEN json_type(payload_json, '$.promptSequence') = 'integer'
                THEN json_extract(payload_json, '$.promptSequence')
            END AS prompt_sequence
          FROM orchestration_events
          WHERE sequence > ${cursor}
            AND sequence <= ${windowEnd}
            AND event_type IN ('subagent.updated', 'turn-item.updated')
            AND json_type(payload_json, '$.promptSequence') = 'integer'
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of rows) referenced.add(row.prompt_sequence);
        cursor = windowEnd;
        yield* betweenPages;
      }
      return referenced;
    });

    const measureMarkedPayloadBytes = Effect.fnUntraced(function* (
      afterSequence: number,
      throughSequence: number,
      betweenPages: Effect.Effect<void>,
    ) {
      let markedPayloadBytes = 0;
      for (let cursor = afterSequence; cursor < throughSequence;) {
        const windowEnd = Math.min(cursor + PAYLOAD_MEASURE_SCAN_WINDOW, throughSequence);
        const volume = yield* sql<{ readonly payload_bytes: number }>`
          SELECT COALESCE(SUM(octet_length(payload_json)), 0) AS payload_bytes
          FROM orchestration_events
          WHERE sequence > ${cursor}
            AND sequence <= ${windowEnd}
        `.pipe(NodeSqliteClient.readOnly);
        markedPayloadBytes += volume[0]?.payload_bytes ?? 0;
        if (markedPayloadBytes >= EVENT_LOG_PRESSURE_BYTES) {
          return markedPayloadBytes;
        }
        cursor = windowEnd;
        if (cursor < throughSequence) {
          yield* Effect.yieldNow;
          yield* betweenPages;
        }
      }
      return markedPayloadBytes;
    });

    const pruneEvents = Effect.fnUntraced(function* (
      throughSequence: number,
      head: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = yield* readPromptReferences(throughSequence, head, betweenPages);
      // Precompute stream heads once to avoid a correlated MAX(sequence) subquery per row.
      const streamHeadRows = yield* sql<{
        readonly sequence: number;
        readonly aggregate_kind: string;
        readonly stream_id: string;
        readonly prompt_sequence: number | null;
      }>`
        SELECT
          heads.sequence AS sequence,
          event.aggregate_kind,
          event.stream_id,
          CASE
            WHEN heads.sequence <= ${throughSequence}
              AND event.event_type IN ('subagent.updated', 'turn-item.updated')
              AND json_type(event.payload_json, '$.promptSequence') = 'integer'
            THEN json_extract(event.payload_json, '$.promptSequence')
          END AS prompt_sequence
        FROM (
          SELECT MAX(sequence) AS sequence FROM orchestration_events
          GROUP BY aggregate_kind, stream_id
        ) AS heads
        JOIN orchestration_events AS event ON event.sequence = heads.sequence
      `.pipe(NodeSqliteClient.readOnly);
      const streamHeads = new Set<number>();
      const streamHeadByKey = new Map<string, number>();
      const streamKey = (aggregateKind: string, streamId: string) =>
        `${aggregateKind}\0${streamId}`;
      for (const row of streamHeadRows) {
        streamHeads.add(row.sequence);
        streamHeadByKey.set(streamKey(row.aggregate_kind, row.stream_id), row.sequence);
        if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
      }
      yield* betweenPages;
      let referencesThrough = head;
      const syncAppended = (readOnly: boolean) =>
        (readOnly
          ? sql<{
              readonly sequence: number;
              readonly aggregate_kind: string;
              readonly stream_id: string;
              readonly prompt_sequence: number | null;
            }>`
              SELECT
                sequence,
                aggregate_kind,
                stream_id,
                CASE
                  WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                    AND json_type(payload_json, '$.promptSequence') = 'integer'
                  THEN json_extract(payload_json, '$.promptSequence')
                END AS prompt_sequence
              FROM orchestration_events
              WHERE sequence > ${referencesThrough}
            `.pipe(NodeSqliteClient.readOnly)
          : sql<{
              readonly sequence: number;
              readonly aggregate_kind: string;
              readonly stream_id: string;
              readonly prompt_sequence: number | null;
            }>`
              SELECT
                sequence,
                aggregate_kind,
                stream_id,
                CASE
                  WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                    AND json_type(payload_json, '$.promptSequence') = 'integer'
                  THEN json_extract(payload_json, '$.promptSequence')
                END AS prompt_sequence
              FROM orchestration_events
              WHERE sequence > ${referencesThrough}
            `
        ).pipe(
          Effect.map((appended) => {
            for (const row of appended) {
              if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
              const key = streamKey(row.aggregate_kind, row.stream_id);
              const previousHead = streamHeadByKey.get(key);
              if (previousHead !== undefined && row.sequence > previousHead) {
                streamHeads.delete(previousHead);
              }
              if (previousHead === undefined || row.sequence > previousHead) {
                streamHeadByKey.set(key, row.sequence);
                streamHeads.add(row.sequence);
              }
              referencesThrough = Math.max(referencesThrough, row.sequence);
            }
          }),
        );
      let deleted = 0;
      let cursor = 0;
      while (cursor < throughSequence) {
        const rows = yield* sql<{ readonly sequence: number; readonly prunable: number }>`
          SELECT
            event.sequence,
            CASE
              WHEN event.application_event_version = 1 THEN 0
              -- The legacy importer treats a thread without thread.created as not yet imported.
              WHEN event.event_type = 'thread.created' THEN 0
              -- Codex usage history reads the selection a run attempt started with.
              WHEN event.event_type = 'run.updated'
                AND json_extract(event.payload_json, '$.status') = 'running' THEN 0
              ELSE 1
            END AS prunable
          FROM orchestration_events AS event
          WHERE event.sequence > ${cursor}
            AND event.sequence <= ${throughSequence}
          ORDER BY event.sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        // If this page contains an initial stream head, check whether a mid-pass commit superseded it.
        if (rows.some((row) => row.prunable === 1 && streamHeads.has(row.sequence))) {
          yield* syncAppended(true);
        }
        const candidates = rows
          .filter((row) => row.prunable === 1 && !streamHeads.has(row.sequence))
          .map((row) => row.sequence);
        // Never hold a transaction or the reader lock across a yield or a rest.
        yield* Effect.yieldNow;
        if (candidates.length > 0) {
          deleted += yield* sql.withTransaction(
            Effect.gen(function* () {
              // Rows appended since the reference scan may borrow a prompt from a candidate.
              yield* syncAppended(false);
              const obsolete = candidates.filter((sequence) => !referenced.has(sequence));
              if (obsolete.length === 0) return 0;
              yield* sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`;
              return obsolete.length;
            }),
          );
          yield* Effect.yieldNow;
        }
        // Rest after every page, including the last, so the next loop starts a fresh slice.
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? throughSequence;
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
              SELECT json_extract(event.payload_json, '$.promptSequence')
              FROM _prune_stream_heads AS heads
              JOIN orchestration_events AS event ON event.sequence = heads.sequence
              WHERE heads.sequence <= ${throughSequence}
                AND event.event_type IN ('subagent.updated', 'turn-item.updated')
                AND json_type(event.payload_json, '$.promptSequence') = 'integer'
            `;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT json_extract(payload_json, '$.promptSequence')
              FROM orchestration_events
              WHERE sequence > ${throughSequence}
                AND sequence <= ${head}
                AND event_type IN ('subagent.updated', 'turn-item.updated')
                AND json_type(payload_json, '$.promptSequence') = 'integer'
            `;
            yield* sql`
              DELETE FROM orchestration_events
              WHERE sequence <= ${throughSequence}
                AND application_event_version <> 1
                AND event_type <> 'thread.created'
                AND NOT (
                  event_type = 'run.updated'
                  AND json_extract(payload_json, '$.status') = 'running'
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
          yield* sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`;
          deletedEventCount += obsolete.length;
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
      WITH RECURSIVE shown(thread_id) AS (
        -- Only deleted threads are candidates, so seed from what live run forks show.
        SELECT CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.forkedFrom.threadId') END
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND (CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run'
        UNION
        SELECT transfer.source_thread_id
        FROM orchestration_v2_projection_context_transfers AS transfer
        JOIN orchestration_v2_projection_threads AS target
          ON target.thread_id = transfer.target_thread_id
        WHERE transfer.type = 'merge_back' AND transfer.status = 'pending'
          AND target.deleted_at IS NULL
        UNION
        SELECT json_extract(fork.payload_json, '$.forkedFrom.threadId')
        FROM shown
        JOIN orchestration_v2_projection_threads AS fork ON fork.thread_id = shown.thread_id
        WHERE json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
      ),
      candidate(thread_id) AS (${
        deletedThreadId === undefined
          ? sql`SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL`
          : // Deleting a fork can release the deleted sources it was the last to show.
            sql`
              SELECT ${deletedThreadId}
              UNION
              SELECT json_extract(fork.payload_json, '$.forkedFrom.threadId')
              FROM candidate
              JOIN orchestration_v2_projection_threads AS fork
                ON fork.thread_id = candidate.thread_id
              WHERE json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
            `
      })
      SELECT thread.thread_id
      FROM candidate
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = candidate.thread_id
      WHERE thread.deleted_at IS NOT NULL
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
              AND json_extract(payload_json, '$.title') IS NOT ${DELETED_THREAD_TITLE}
          )`,
                sql`json_type(thread.payload_json, '$.guestShare') IS NOT NULL`,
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
                      AND json_extract(payload_json, '$.status') = 'running'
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
      let purged = 0;
      // Each statement commits on its own, so a huge thread never holds the writer for long.
      const drain = Effect.fnUntraced(function* (
        deleteBatch: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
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
              event_type = 'run.updated' AND json_extract(payload_json, '$.status') = 'running'
            )
            AND ${stillDeleted}
        `;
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
        yield* drain(sql`
          DELETE FROM orchestration_events
          WHERE sequence IN (
            SELECT sequence FROM orchestration_events
              INDEXED BY idx_orchestration_events_agent_stream_sequence
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = ${threadId}
              AND event_type NOT IN ('thread.created', 'thread.deleted')
              AND NOT (
                event_type = 'run.updated' AND json_extract(payload_json, '$.status') = 'running'
              )
              AND sequence < (
                SELECT MAX(sequence) FROM orchestration_events
                WHERE application_event_version = 2
                  AND aggregate_kind = 'thread'
                  AND stream_id = ${threadId}
              )
            -- Newest first: a row borrowing its prompt goes before the anchor it borrows from.
            ORDER BY sequence DESC
            LIMIT ${PURGE_BATCH_SIZE}
          )
            AND ${stillDeleted}
          RETURNING 1 AS purged
        `);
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
            WHEN json_type(payload_json, '$.title') = 'text'
              THEN json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE})
            ELSE json_remove(payload_json, '$.feedback', '$.answers')
          END,
            last_error = NULL
          WHERE thread_id = ${threadId} AND status = 'failed' AND ${stillDeleted}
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
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          let purged = 0;
          for (const { thread_id: threadId } of threads) {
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
                  event_type = 'run.updated' AND json_extract(payload_json, '$.status') = 'running'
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
                  event_type = 'run.updated' AND json_extract(payload_json, '$.status') = 'running'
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
                WHEN json_type(payload_json, '$.title') = 'text'
                  THEN json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE})
                ELSE json_remove(payload_json, '$.feedback', '$.answers')
              END,
                last_error = NULL
              WHERE thread_id = ${threadId} AND status = 'failed'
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
    });

    const purgeDeletedThread: ProjectionMaintenanceV2Shape["purgeDeletedThread"] = (threadId) =>
      purgeThreads(threadId, Effect.void).pipe(
        Effect.withSpan("ProjectionMaintenance.purgeDeletedThread"),
        Effect.mapError(
          (cause) => new ProjectionMaintenanceError({ operation: "purge deleted thread", cause }),
        ),
      );

    // Compacts oversized tool/command/checkpoint turn items on cold, idle threads without touching
    // recent active threads or conversation messages. Iterates eligible cold threads via the
    // thread table first so each turn-item query stays bounded to one thread's index slice.
    const compactColdTurnItems = Effect.fnUntraced(function* (
      now: DateTime.Utc,
      betweenPages: Effect.Effect<void>,
      watermark: {
        readonly projected: number;
        readonly effectivePrunedThrough: number;
        readonly previousWatermark: MetadataRow | undefined;
      },
    ) {
      const nowMs = DateTime.toEpochMillis(now);
      const coldCutoff = DateTime.formatIso(
        DateTime.makeUnsafe(nowMs - Duration.toMillis(COLD_THREAD_MIN_AGE)),
      );
      const archivedCutoff = DateTime.formatIso(
        DateTime.makeUnsafe(nowMs - Duration.toMillis(COLD_ARCHIVED_THREAD_MIN_AGE)),
      );
      const { projected, effectivePrunedThrough, previousWatermark } = watermark;
      const prevMs =
        previousWatermark === undefined ? Number.NaN : Date.parse(previousWatermark.updated_at);
      const useIncrementalFilter =
        previousWatermark !== undefined &&
        previousWatermark.schema_version === COLD_COMPACTION_VERSION &&
        Number.isFinite(prevMs) &&
        prevMs <= nowMs &&
        previousWatermark.last_sequence <= projected &&
        previousWatermark.last_sequence >= effectivePrunedThrough;
      const incrementalFilter = useIncrementalFilter
        ? (() => {
            const prevColdCutoff = DateTime.formatIso(
              DateTime.makeUnsafe(prevMs - Duration.toMillis(COLD_THREAD_MIN_AGE)),
            );
            const prevArchivedCutoff = DateTime.formatIso(
              DateTime.makeUnsafe(prevMs - Duration.toMillis(COLD_ARCHIVED_THREAD_MIN_AGE)),
            );
            return sql`(
              (
                thread.updated_at > ${prevArchivedCutoff}
                AND thread.updated_at <= ${archivedCutoff}
                AND (
                  thread.archived_at IS NOT NULL
                  OR (
                    json_valid(thread.payload_json)
                    AND (
                      json_extract(thread.payload_json, '$.settledAt') IS NOT NULL
                      OR json_extract(thread.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                    )
                  )
                )
              )
              OR (
                thread.updated_at > ${prevColdCutoff}
                AND thread.updated_at <= ${coldCutoff}
              )
              OR EXISTS (
                SELECT 1
                FROM orchestration_events AS event
                WHERE event.stream_id = thread.thread_id
                  AND event.sequence > ${previousWatermark.last_sequence}
                  AND event.application_event_version = 2
                  AND event.aggregate_kind = 'thread'
              )
              OR EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_context_transfers AS transfer
                WHERE transfer.source_thread_id = thread.thread_id
                  AND transfer.type = 'merge_back'
                  AND transfer.updated_at >= ${previousWatermark.updated_at}
              )
              OR EXISTS (
                SELECT 1
                FROM orchestration_v2_legacy_imports AS imp
                WHERE imp.thread_id = thread.thread_id
                  AND imp.transcript_imported_at >= ${previousWatermark.updated_at}
              )
            )`;
          })()
        : sql`1 = 1`;
      const coldThreads = yield* sql<{ readonly thread_id: string }>`
        SELECT thread.thread_id
        FROM orchestration_v2_projection_threads AS thread
        WHERE thread.deleted_at IS NULL
          AND (
            (thread.archived_at IS NOT NULL AND thread.updated_at <= ${archivedCutoff})
            OR thread.updated_at <= ${coldCutoff}
            -- Settled threads keep no further work, so they only need the short archive grace.
            OR (
              thread.updated_at <= ${archivedCutoff}
              AND json_valid(thread.payload_json)
              AND json_extract(thread.payload_json, '$.settledAt') IS NOT NULL
            )
            -- Finished delegated subagents pile up turn items faster than user threads do.
            OR (
              thread.updated_at <= ${archivedCutoff}
              AND json_valid(thread.payload_json)
              AND json_extract(thread.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS run
            WHERE run.thread_id = thread.thread_id
              AND run.status IN ('preparing', 'starting', 'running', 'waiting')
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_context_transfers AS transfer
            WHERE transfer.source_thread_id = thread.thread_id
              AND transfer.type = 'merge_back'
              AND transfer.status = 'pending'
          )
          AND ${incrementalFilter}
        ORDER BY thread.updated_at ASC, thread.thread_id ASC
      `.pipe(NodeSqliteClient.readOnly);

      const findPreservedImageTurnItemIds = Effect.fnUntraced(function* (threadId: string) {
        const quickIds = yield* sql<{ readonly turn_item_id: string }>`
          SELECT ti.turn_item_id
          FROM orchestration_v2_projection_turn_items AS ti
          WHERE ti.thread_id = ${threadId}
            AND ti.type = 'dynamic_tool'
            AND instr(ti.payload_json, '"image"') > 0
          ORDER BY ti.ordinal DESC, ti.turn_item_id DESC
          LIMIT ${COLD_PRESERVED_IMAGE_ITEMS_PER_THREAD + 1}
        `.pipe(NodeSqliteClient.readOnly);
        if (quickIds.length <= COLD_PRESERVED_IMAGE_ITEMS_PER_THREAD) {
          return new Set(quickIds.map((row) => row.turn_item_id));
        }
        const preserved = new Set<string>();
        let imageCursor: { readonly ordinal: number; readonly turnItemId: string } | undefined;
        while (preserved.size < COLD_PRESERVED_IMAGE_ITEMS_PER_THREAD) {
          const candidates = yield* (
            imageCursor === undefined
              ? sql<{
                  readonly turn_item_id: string;
                  readonly ordinal: number;
                  readonly payload_json: string;
                }>`
                  SELECT ti.turn_item_id, ti.ordinal, ti.payload_json
                  FROM orchestration_v2_projection_turn_items AS ti
                  WHERE ti.thread_id = ${threadId}
                    AND ti.type = 'dynamic_tool'
                    AND instr(ti.payload_json, '"image"') > 0
                  ORDER BY ti.ordinal DESC, ti.turn_item_id DESC
                  LIMIT ${COLD_IMAGE_SCAN_BATCH_SIZE}
                `
              : sql<{
                  readonly turn_item_id: string;
                  readonly ordinal: number;
                  readonly payload_json: string;
                }>`
                  SELECT ti.turn_item_id, ti.ordinal, ti.payload_json
                  FROM orchestration_v2_projection_turn_items AS ti
                  WHERE ti.thread_id = ${threadId}
                    AND ti.type = 'dynamic_tool'
                    AND instr(ti.payload_json, '"image"') > 0
                    AND (
                      ti.ordinal < ${imageCursor.ordinal}
                      OR (ti.ordinal = ${imageCursor.ordinal} AND ti.turn_item_id < ${imageCursor.turnItemId})
                    )
                  ORDER BY ti.ordinal DESC, ti.turn_item_id DESC
                  LIMIT ${COLD_IMAGE_SCAN_BATCH_SIZE}
                `
          ).pipe(NodeSqliteClient.readOnly);
          if (candidates.length === 0) break;
          for (const candidate of candidates) {
            const decoded = yield* decodeTurnItemJson(candidate.payload_json).pipe(Effect.option);
            if (
              decoded._tag === "Some" &&
              decoded.value.type === "dynamic_tool" &&
              !isPreservedRichDynamicToolItem(decoded.value) &&
              hasInlineToolOutputImage(decoded.value.output)
            ) {
              preserved.add(candidate.turn_item_id);
              if (preserved.size >= COLD_PRESERVED_IMAGE_ITEMS_PER_THREAD) break;
            }
          }
          yield* Effect.yieldNow;
          yield* betweenPages;
          if (candidates.length < COLD_IMAGE_SCAN_BATCH_SIZE) break;
          const last = candidates.at(-1)!;
          imageCursor = { ordinal: last.ordinal, turnItemId: last.turn_item_id };
        }
        return preserved;
      });

      let compacted = 0;
      for (const { thread_id: threadId } of coldThreads) {
        let preservedImageTurnItemIds: ReadonlySet<string> | undefined;
        let cursor: { readonly ordinal: number; readonly turnItemId: string } | undefined;
        for (;;) {
          const rows = yield* (
            cursor === undefined
              ? sql<{
                  readonly turn_item_id: string;
                  readonly ordinal: number;
                  readonly updated_at: string;
                  readonly payload_json: string | null;
                }>`
                  SELECT
                    ti.turn_item_id,
                    ti.ordinal,
                    ti.updated_at,
                    CASE
                      WHEN ti.type IN ('reasoning', 'file_change')
                        AND octet_length(ti.payload_json) > ${COLD_REASONING_TRIGGER_BYTES}
                      THEN ti.payload_json
                      WHEN ti.type NOT IN ('reasoning', 'file_change')
                        AND octet_length(ti.payload_json) > ${COLD_TURN_ITEM_MIN_BYTES}
                      THEN ti.payload_json
                    END AS payload_json
                  FROM orchestration_v2_projection_turn_items AS ti
                  WHERE ti.thread_id = ${threadId}
                  ORDER BY ti.ordinal ASC, ti.turn_item_id ASC
                  LIMIT ${COLD_COMPACT_BATCH_SIZE}
                `
              : sql<{
                  readonly turn_item_id: string;
                  readonly ordinal: number;
                  readonly updated_at: string;
                  readonly payload_json: string | null;
                }>`
                  SELECT
                    ti.turn_item_id,
                    ti.ordinal,
                    ti.updated_at,
                    CASE
                      WHEN ti.type IN ('reasoning', 'file_change')
                        AND octet_length(ti.payload_json) > ${COLD_REASONING_TRIGGER_BYTES}
                      THEN ti.payload_json
                      WHEN ti.type NOT IN ('reasoning', 'file_change')
                        AND octet_length(ti.payload_json) > ${COLD_TURN_ITEM_MIN_BYTES}
                      THEN ti.payload_json
                    END AS payload_json
                  FROM orchestration_v2_projection_turn_items AS ti
                  WHERE ti.thread_id = ${threadId}
                    AND (
                      ti.ordinal > ${cursor.ordinal}
                      OR (ti.ordinal = ${cursor.ordinal} AND ti.turn_item_id > ${cursor.turnItemId})
                    )
                  ORDER BY ti.ordinal ASC, ti.turn_item_id ASC
                  LIMIT ${COLD_COMPACT_BATCH_SIZE}
                `
          ).pipe(NodeSqliteClient.readOnly);
          if (rows.length === 0) break;
          const updates: Array<{
            readonly turnItemId: string;
            readonly updatedAt: string;
            readonly payloadJson: string;
          }> = [];
          for (const row of rows) {
            // The page still reads every row so it stays bounded, but only oversized payloads
            // cross the worker boundary; small ones stay out of the JS heap.
            if (row.payload_json === null) continue;
            const decoded = yield* decodeTurnItemJson(row.payload_json).pipe(Effect.option);
            if (decoded._tag === "None") continue;
            let stripInlineImages = false;
            if (
              decoded.value.type === "dynamic_tool" &&
              hasInlineToolOutputImage(decoded.value.output)
            ) {
              preservedImageTurnItemIds ??= yield* findPreservedImageTurnItemIds(threadId);
              stripInlineImages = !preservedImageTurnItemIds.has(row.turn_item_id);
            }
            const next = compactTurnItemForColdStorage(decoded.value, { stripInlineImages });
            if (next === decoded.value) continue;
            const nextJson = yield* encodeTurnItemJson(next).pipe(Effect.option);
            if (nextJson._tag === "None") continue;
            if (
              Buffer.byteLength(nextJson.value, "utf8") >=
              Buffer.byteLength(row.payload_json, "utf8")
            ) {
              continue;
            }
            updates.push({
              turnItemId: row.turn_item_id,
              updatedAt: row.updated_at,
              payloadJson: nextJson.value,
            });
          }
          yield* Effect.yieldNow;
          if (updates.length > 0) {
            yield* sql.withTransaction(
              Effect.forEach(
                updates,
                (update) =>
                  sql`
                    UPDATE orchestration_v2_projection_turn_items
                    SET payload_json = ${update.payloadJson}
                    WHERE turn_item_id = ${update.turnItemId}
                      AND updated_at = ${update.updatedAt}
                  `,
                { discard: true },
              ),
            );
            compacted += updates.length;
            yield* Effect.yieldNow;
          }
          yield* betweenPages;
          if (rows.length < COLD_COMPACT_BATCH_SIZE) break;
          const last = rows.at(-1)!;
          cursor = { ordinal: last.ordinal, turnItemId: last.turn_item_id };
        }
      }
      yield* writeMetadata(COLD_COMPACTION_THROUGH, projected, now, COLD_COMPACTION_VERSION);
      return compacted;
    });

    // Settled outbox rows are pruned by the outbox's own hourly worker
    // (`EffectOutbox.layerPruneWorker`), which owns the retention predicate and continuation
    // protection. This pass only purges rows that belong to a deleted thread.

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
          SELECT projection_name, schema_version, last_sequence, updated_at
          FROM orchestration_v2_projection_metadata
          WHERE projection_name IN (
            'thread-projections', ${EVENT_LOG_PRUNE_MARK}, ${EVENT_LOG_PRUNED_THROUGH},
            ${LEGACY_RECEIPTS_THROUGH}, ${COLD_COMPACTION_THROUGH}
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
        let markIsDue = false;
        if (mark !== undefined) {
          const markAgeMs = DateTime.toEpochMillis(now) - Date.parse(mark.updated_at);
          if (markAgeMs >= Duration.toMillis(RETAINED_EVENT_HISTORY)) {
            markIsDue = true;
          } else if (
            markAgeMs >= Duration.toMillis(PRESSURE_RETAINED_EVENT_HISTORY) &&
            mark.last_sequence > prunedThrough
          ) {
            const markedPayloadBytes = yield* measureMarkedPayloadBytes(
              prunedThrough,
              mark.last_sequence,
              betweenPages,
            );
            markIsDue = isEventLogMarkDue({
              markAgeMs,
              markedPayloadBytes,
            });
          }
        }
        let effectivePrunedThrough = prunedThrough;
        if (mark !== undefined && markIsDue) {
          const throughSequence = Math.max(Math.min(mark.last_sequence, projected), prunedThrough);
          effectivePrunedThrough = throughSequence;
          if (throughSequence > prunedThrough) {
            // Publish the boundary first so resuming clients take a snapshot, never a partial replay.
            yield* writeMetadata(EVENT_LOG_PRUNED_THROUGH, throughSequence, now);
          }
          deletedEventCount += offline
            ? yield* pruneEventsOffline(throughSequence, head)
            : yield* pruneEvents(throughSequence, head, betweenPages);
        }
        // Also advance an empty mark (`last_sequence <= prunedThrough`) once new events arrive so
        // a burst after a quiet window starts its 2h/24h retention clock instead of waiting 24h.
        const markEmptyAndStale =
          mark !== undefined && mark.last_sequence <= prunedThrough && head > prunedThrough;
        if (mark === undefined || markIsDue || markEmptyAndStale) {
          yield* writeMetadata(EVENT_LOG_PRUNE_MARK, head, now);
        }

        // Catches threads deleted before purging existed, and any purge a crash interrupted.
        // It runs first so the legacy prune below takes the v1 events of threads it marks.
        const purgedRowCount = offline
          ? yield* purgeThreadsOffline()
          : yield* purgeThreads(undefined, betweenPages);

        const receiptRowId = bounds[0]?.receipt_row_id ?? 0;
        const legacyReceiptsThrough = read(LEGACY_RECEIPTS_THROUGH)?.last_sequence;
        const throughReceiptRowId = Math.min(receiptRowId, legacyReceiptsThrough ?? receiptRowId);
        const legacy = offline
          ? yield* pruneImportedLegacyHistoryOffline(head, throughReceiptRowId)
          : yield* pruneImportedLegacyHistory(head, throughReceiptRowId, betweenPages);
        deletedEventCount += legacy.deletedEventCount;
        if (legacy.legacyReceiptsThrough !== legacyReceiptsThrough) {
          yield* writeMetadata(LEGACY_RECEIPTS_THROUGH, legacy.legacyReceiptsThrough, now);
        }

        // A pending request keeps a recent row; only spent or expired credentials age out.
        const pairingLinkCutoff = DateTime.formatIso(
          DateTime.makeUnsafe(
            DateTime.toEpochMillis(now) - Duration.toMillis(AUTH_PAIRING_LINK_RETENTION),
          ),
        );
        yield* sql`
          DELETE FROM auth_pairing_links
          WHERE (consumed_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at <= ${pairingLinkCutoff})
            AND created_at <= ${pairingLinkCutoff}
        `;

        const compactedTurnItemCount = yield* compactColdTurnItems(now, betweenPages, {
          projected,
          effectivePrunedThrough,
          previousWatermark: read(COLD_COMPACTION_THROUGH),
        });

        const pageSizeRows = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
        const pageSize = pageSizeRows[0]?.page_size ?? 0;
        const readReclaimableBytes = Effect.gen(function* () {
          const freelistRows = yield* sql<{
            readonly freelist_count: number;
          }>`PRAGMA freelist_count`;
          return (freelistRows[0]?.freelist_count ?? 0) * pageSize;
        });
        let reclaimableBytes = yield* readReclaimableBytes;
        const autoVacuumRows = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
        if (
          shouldReclaimFreelistPages({
            autoVacuum: autoVacuumRows[0]?.auto_vacuum ?? 0,
            reclaimableBytes,
          })
        ) {
          // Bounded, so a large freelist never holds the writer for the length of a full vacuum.
          yield* sql`PRAGMA incremental_vacuum(4096)`;
          reclaimableBytes = yield* readReclaimableBytes;
        }

        return {
          deletedEventCount,
          deletedReceiptCount: legacy.deletedReceiptCount,
          purgedRowCount,
          compactedTurnItemCount,
          reclaimableBytes,
        };
      },
      Effect.mapError(
        (cause) => new ProjectionMaintenanceError({ operation: "prune event store", cause }),
      ),
    );

    return ProjectionMaintenanceV2.of({ pruneEventStore, purgeDeletedThread });
  }),
);
