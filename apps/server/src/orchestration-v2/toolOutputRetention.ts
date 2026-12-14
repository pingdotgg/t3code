import { OrchestrationV2TurnItemJson } from "@t3tools/contracts";
import { limitCommandOutput } from "@t3tools/provider-core/server/handoffBudget";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  commandIndicatesFailure,
  compactDynamicToolOutput,
  previewRecordingIdFromToolItem,
  toolOutputImages,
  toolOutputIndicatesFailure,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { compactedToolOutput } from "./compactedToolOutput.ts";
import * as ThreadViewers from "./ThreadViewers.ts";

const PAGE_SIZE = 32;
const THREAD_LIMIT = 500;
const PAGE_BYTES = 256 * 1024;
// A single oversized row otherwise defeats the page budget. Leave very large artifacts alone.
const MAX_ITEM_BYTES = 2 * 1024 * 1024;

const encodeReplacements = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
);
const decodeTool = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestrationV2TurnItemJson));

// Large MCP results can exceed the summary parser's budget and carry JSON escaped inside text blocks.
const EMBEDDED_ERROR =
  /"(?:is_?error|failed)\\*"\s*:(?!\s*false\b)|"error\\*"\s*:(?!\s*null\b)|OrchestratorMcpFailure/i;
const EMBEDDED_ASSET = /"attachmentId\\*"\s*:|"(?:image|audio|resource|resource_link)\\*"/i;

// A string replaces the body with the portable handoff tail. Null expires it entirely.
function retainedOutput(payloadJson: string): string | null | undefined {
  const decoded = decodeTool(payloadJson);
  if (decoded._tag === "None") return;
  const item = decoded.value;
  if (item.status !== "completed") return;
  if (item.type === "command_execution") {
    if (!item.output || item.outputIndicatesFailure || commandIndicatesFailure(item)) return;
    const limited = limitCommandOutput(item);
    if (
      limited.type !== "command_execution" ||
      !limited.output ||
      limited.output.length >= item.output.length
    )
      return;
    // Splitting a surrogate pair can leave a shorter tail that changes on a second handoff.
    const repeated = limitCommandOutput(limited);
    return repeated.type === "command_execution" && repeated.output === limited.output
      ? limited.output
      : undefined;
  }
  if (
    item.type !== "dynamic_tool" ||
    item.output == null ||
    item.outputOmitted ||
    item.outputExpired ||
    item.viewedImagePath
  )
    return;
  // Even non-inline tools can carry links, recordings, or the only copy of an image.
  if (
    compactDynamicToolOutput(item.output, item.toolName) !== undefined ||
    previewRecordingIdFromToolItem(item) !== undefined ||
    toolOutputImages(item.output).length > 0
  )
    return;
  const text = typeof item.output === "string" ? item.output : JSON.stringify(item.output);
  if (EMBEDDED_ERROR.test(text) || EMBEDDED_ASSET.test(text)) return;
  // The marker itself costs more than an empty or very short result.
  if (text.trim().length > 8 && !toolOutputIndicatesFailure(text)) return null;
}

export const expireToolOutputs = Effect.fn("ProjectionMaintenance.expireToolOutputs")(function* (
  now: DateTime.Utc,
  prunedThrough: number,
  afterThread: number,
  betweenPages: Effect.Effect<void>,
) {
  const sql = yield* SqlClient.SqlClient;
  const viewers = yield* ThreadViewers.ThreadViewers;
  const cutoff = DateTime.subtract(now, { days: 30 });
  const cutoffIso = DateTime.formatIso(cutoff);
  // A visit changes read state without bumping updated_at. Mark Unread can rewind
  // lastVisitedAt, but opens.openedAt retains the server time of the last open.
  const idle = sql`
    thread.created_at <= ${cutoffIso} AND thread.updated_at <= ${cutoffIso}
    AND COALESCE(json_extract(thread.payload_json, '$.lastVisitedAt'), '') <= ${cutoffIso}
    AND COALESCE(json_extract(thread.payload_json, '$.opens.openedAt'), 0) <= ${DateTime.toEpochMillis(cutoff)}
  `;
  // EventSink commits the event and projection together. Rechecking on the writer
  // rejects even backdated updates and keeps all affected events outside replay.
  const outsideReplay = sql`NOT EXISTS (
    SELECT 1 FROM orchestration_events
    WHERE application_event_version = 2 AND aggregate_kind = 'thread'
      AND stream_id = thread.thread_id AND sequence > ${prunedThrough}
  )`;
  // A pending merge can reference the source from another thread's stream.
  const unreferenced = sql`NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_context_transfers
    WHERE source_thread_id = thread.thread_id AND status = 'pending'
  )`;
  const [bound] = yield* sql<{ last: number }>`
    SELECT COALESCE(MAX(rowid), 0) AS last FROM orchestration_v2_projection_threads
  `.pipe(NodeSqliteClient.readOnly);
  const lastThread = bound!.last;
  const threads = yield* sql<{ rowid: number; thread_id: string; idle: number }>`
    SELECT thread.rowid, thread.thread_id, (${idle}) AS idle
    FROM orchestration_v2_projection_threads AS thread
    WHERE thread.rowid > ${afterThread} AND thread.rowid <= ${lastThread}
      AND thread.deleted_at IS NULL AND json_valid(thread.payload_json)
      AND (${idle} OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items AS boundary
        WHERE boundary.thread_id = thread.thread_id
          AND boundary.type = 'compaction' AND boundary.status = 'completed'
          AND boundary.provider_thread_id = thread.active_provider_thread_id
          AND json_valid(boundary.payload_json)
          AND json_type(boundary.payload_json, '$.compactedNativeThreadId') = 'text'
      ))
      AND json_extract(thread.payload_json, '$.pinnedAt') IS NULL
      AND json_extract(thread.payload_json, '$.guestShare') IS NULL
      AND ${outsideReplay}
      AND thread.thread_id NOT IN (
        SELECT json_extract(payload_json, '$.forkedFrom.threadId')
        FROM orchestration_v2_projection_threads
        WHERE json_valid(payload_json) AND json_extract(payload_json, '$.forkedFrom.threadId') IS NOT NULL
      )
      AND ${unreferenced}
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE thread_id = thread.thread_id AND status IN ('queued','preparing','starting','running','waiting')
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items
        WHERE thread_id = thread.thread_id AND type IN ('command_execution','dynamic_tool','subagent')
          AND status IN ('pending','running','waiting')
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_subagents
        WHERE thread_id = thread.thread_id AND status IN ('pending','running','waiting')
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runtime_requests
        WHERE thread_id = thread.thread_id AND status = 'pending'
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE thread_id = thread.thread_id AND CASE WHEN json_valid(payload_json)
          THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0 ELSE 0 END
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox
        WHERE thread_id = thread.thread_id AND status IN ('pending','running')
      )
    ORDER BY thread.rowid LIMIT ${THREAD_LIMIT}
  `.pipe(NodeSqliteClient.readOnly);
  let expired = 0;
  for (const { thread_id: threadId, idle: isIdle } of threads) {
    const eligible = isIdle
      ? sql`item.updated_at <= ${cutoffIso}`
      : yield* compactedToolOutput(threadId);
    if (!eligible) continue;
    for (const type of ["command_execution", "dynamic_tool"]) {
      let cursor = 0;
      while (!viewers.isViewed(threadId)) {
        yield* betweenPages;
        const keys = yield* sql<{ rowid: number; bytes: number }>`
          SELECT item.rowid, octet_length(item.payload_json) AS bytes
          FROM orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
          WHERE item.thread_id = ${threadId} AND item.type = ${type} AND item.status = 'completed'
            AND item.rowid > ${cursor} AND item.inline_work_output = 0
            AND ${eligible} AND octet_length(item.payload_json) <= ${MAX_ITEM_BYTES}
          ORDER BY item.rowid LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        if (keys.length === 0) break;
        let bytes = 0;
        const ids = [];
        for (const key of keys) {
          if (bytes + key.bytes > PAGE_BYTES && ids.length > 0) break;
          ids.push(key.rowid);
          bytes += key.bytes;
          cursor = key.rowid;
        }
        const rows = yield* sql<{ rowid: number; payload_json: string }>`
          SELECT rowid, payload_json FROM orchestration_v2_projection_turn_items
          WHERE rowid IN ${sql.in(ids)} AND json_valid(payload_json)
            AND json_type(payload_json, '$.output') IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly);
        const replacements: Record<string, string | null> = {};
        for (const row of rows) {
          const output = retainedOutput(row.payload_json);
          if (output !== undefined) replacements[row.rowid] = output;
        }
        if (Object.keys(replacements).length === 0 || viewers.isViewed(threadId)) continue;
        // A fork writes its own stream, so check new threads separately.
        // Without NOT INDEXED SQLite walks every item in the thread for each page.
        const changed = yield* sql`
          UPDATE orchestration_v2_projection_turn_items AS item NOT INDEXED
          SET payload_json = CASE WHEN change.value IS NULL
            THEN json_set(json_remove(item.payload_json, '$.output'), '$.outputExpired', json('true'))
            ELSE json_set(item.payload_json, '$.output', change.value)
          END
          FROM json_each(${encodeReplacements(replacements)}) AS change
          WHERE item.rowid = CAST(change.key AS INTEGER)
            AND item.thread_id = ${threadId}
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_threads AS thread
              WHERE thread.thread_id = ${threadId} AND ${outsideReplay} AND ${unreferenced}
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_threads
              WHERE rowid > ${lastThread} AND json_valid(payload_json)
                AND json_extract(payload_json, '$.forkedFrom.threadId') = ${threadId}
            )
          RETURNING turn_item_id
        `;
        expired += changed.length;
        if (changed.length === 0) break;
      }
    }
  }
  return { expired, cursor: threads.length < THREAD_LIMIT ? 0 : threads.at(-1)!.rowid };
});
