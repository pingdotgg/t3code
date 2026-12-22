import { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { estimateSerializedBytes } from "./LiveStreamBudget.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { buildBoundedThreadProjection } from "./threadHistoryPaging.ts";
import { boundedSnapshotResponseFields } from "./ThreadStream.ts";
import { projectThreadProjectionForWire } from "./WireProjection.ts";

const MAX_THREAD_FIRST_LOOKS = 12;

const FIRST_LOOKS_BUILD_MS = 1_500;

/** About 50 KB compressed: the looks load ahead of every full page, so they must stay small. */
const MAX_FIRST_LOOKS_BYTES = 256 * 1024;

/**
 * About two phone screens. The newest row always fits, however long it is. Rows get half of
 * `maxEncodedBytes`, and each counts its text twice, as a row and as its message.
 */
const FIRST_LOOK_POLICY = {
  maxUserTurns: 4,
  maxItems: 12,
  maxEncodedBytes: 32 * 1024,
  trimUnmatchedTurn: true,
} as const;

/**
 * The end of a thread, with finished work folded to its header. It is a bounded snapshot without
 * the records that only events need, so a client can draw it but must not apply events to it.
 * Subagent records stay whole: clients count a turn's agents from them, not from its rows.
 */
const buildThreadFirstLook = Effect.fn("ThreadFirstLook.build")(function* (threadId: ThreadId) {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const window = yield* threadManagement.getThreadSnapshotWindow(threadId, {
    rowLimit: FIRST_LOOK_POLICY.maxItems + 2,
    userTurnLimit: FIRST_LOOK_POLICY.maxUserTurns,
    deferWork: "turn",
    inlineWorkItemLimit: 1,
    pruneOffWindowMessages: true,
  });
  const bounded = buildBoundedThreadProjection({
    projection: {
      ...projectThreadProjectionForWire(window.projection),
      attempts: [],
      nodes: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      checkpointScopes: [],
      contextHandoffs: [],
      contextTransfers: [],
    },
    snapshotSequence: window.snapshotSequence,
    policy: FIRST_LOOK_POLICY,
    pruneOffWindowMessages: true,
  });
  const { projection } = bounded;
  const items = projection.visibleTurnItems.map((row) => row.item);
  const runIds = new Set(items.map((item) => item.runId));
  const messageIds = new Set(
    items.flatMap((item) => ("messageId" in item ? [item.messageId] : [])),
  );
  const checkpointIds = new Set(
    items.flatMap((item) => (item.type === "checkpoint" ? [item.checkpointId] : [])),
  );
  return {
    snapshotSequence: window.snapshotSequence,
    ...boundedSnapshotResponseFields({
      bounded: {
        ...bounded,
        projection: {
          ...projection,
          runs: projection.runs.filter(
            (run, index) => index === projection.runs.length - 1 || runIds.has(run.id),
          ),
          messages: projection.messages.filter((message) => messageIds.has(message.id)),
          checkpoints: projection.checkpoints.filter((entry) => checkpointIds.has(entry.id)),
        },
      },
      compactTurnItems: true,
      dedupeBodies: true,
      compactIds: true,
      compactItemBodies: true,
    }),
  };
});

/**
 * Listed threads whose latest run finished, or stopped to ask, after `updatedAfter`, newest first.
 * The index walk stops at the limit. With fewer matches it reads every thread changed since then.
 */
const finishedThreadIds = Effect.fn("ThreadFirstLook.finishedThreadIds")(function* (
  updatedAfter: DateTime.Utc,
) {
  const sql = yield* SqlClient.SqlClient;
  const after = DateTime.formatIso(updatedAfter);
  const field = (path: string) =>
    sql`CASE WHEN json_valid(thread.payload_json) THEN json_extract(thread.payload_json, ${sql.literal(`'${path}'`)}) END`;
  const rows = yield* sql<{ readonly thread_id: string }>`
    SELECT thread.thread_id
    FROM orchestration_v2_projection_threads AS thread
      INDEXED BY orchestration_v2_projection_threads_active_shell_idx
    CROSS JOIN orchestration_v2_projection_runs AS latest ON latest.run_id = (
      SELECT run.run_id FROM orchestration_v2_projection_runs AS run
      WHERE run.thread_id = thread.thread_id
        AND run.status <> 'queued'
        AND NOT (run.status = 'cancelled' AND json_extract(run.payload_json, '$.startedAt') IS NULL)
      ORDER BY (run.completed_at IS NULL) DESC, run.completed_at DESC, run.ordinal DESC, run.run_id DESC
      LIMIT 1
    )
    WHERE thread.deleted_at IS NULL AND thread.archived_at IS NULL
      AND thread.updated_at > ${after}
      AND ${field("$.lineage.relationshipToParent")} IS NOT 'subagent'
      AND ${field("$.lineage.sideChat")} IS NOT 1
      AND ${field("$.settledOverride")} IS NOT 'settled'
      AND ${field("$.lineage.workflowStep")} IS NOT 1
      AND (latest.completed_at > ${after} OR latest.status = 'waiting')
    ORDER BY thread.updated_at DESC
    LIMIT ${MAX_THREAD_FIRST_LOOKS}
  `;
  return rows.map((row) => ThreadId.make(row.thread_id));
});

/**
 * One at a time, so building them never holds the event loop for more than one thread. A busy
 * server answers with the ones it built in time: the client's full pages wait for this answer.
 */
export const loadThreadFirstLooks = Effect.fn("ThreadFirstLook.load")(function* (
  updatedAfter: DateTime.Utc,
) {
  const looks: Array<Effect.Success<ReturnType<typeof buildThreadFirstLook>>> = [];
  let bytes = 0;
  const startedAt = yield* Clock.currentTimeMillis;
  for (const threadId of yield* finishedThreadIds(updatedAfter)) {
    if ((yield* Clock.currentTimeMillis) - startedAt > FIRST_LOOKS_BUILD_MS) break;
    // A thread deleted or unreadable since the query costs its own look only.
    const look = yield* buildThreadFirstLook(threadId).pipe(
      Effect.catch((cause) =>
        Effect.logDebug("Left out a thread's first look.").pipe(
          Effect.annotateLogs({ threadId, cause }),
          Effect.as(null),
        ),
      ),
    );
    if (look === null) continue;
    // One huge message must not hold back the other threads: its thread waits for its full page.
    const size = estimateSerializedBytes(look);
    if (bytes + size > MAX_FIRST_LOOKS_BYTES) continue;
    bytes += size;
    looks.push(look);
  }
  return looks;
});
