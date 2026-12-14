import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  EVENT_LOG_PRUNED_THROUGH,
  subagentPruneMark,
} from "../persistence/OrchestrationEventStore.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "./ProjectionStore.ts";

// A child is one commit. Leave unusually large transcripts intact rather than blocking the
// foreground writer or letting a restart or a follow-up see half of a transcript.
const MAX_ITEMS = 512;
const MAX_BYTES = 8 * 1024 * 1024;
const PAGE_SIZE = 32;

export const pruneIdleSubagents = Effect.fn("ProjectionMaintenance.pruneIdleSubagents")(function* (
  sql: SqlClient.SqlClient,
  now: DateTime.Utc,
  betweenPages: Effect.Effect<void>,
) {
  const cutoff = DateTime.formatIso(DateTime.subtract(now, { days: 14 }));

  // Both sides must still be idle inside the write transaction. A provider can keep working
  // after its run ends, and a completed task can still owe the parent a wake.
  const idle = (alias: "child" | "parent") => {
    const thread = sql.literal(alias);
    const id = sql`${thread}.thread_id`;
    const data = sql`${thread}.payload_json`;
    return sql`
      ${thread}.deleted_at IS NULL AND ${thread}.updated_at <= ${cutoff}
      AND COALESCE(json_extract(${data}, '$.lastVisitedAt'), '') <= ${cutoff}
      AND json_extract(${data}, '$.pinnedAt') IS NULL
      AND json_extract(${data}, '$.settledOverride') IS NOT 'active'
      AND json_extract(${data}, '$.autoSettleDisabledAt') IS NULL
      AND json_extract(${data}, '$.snoozedUntil') IS NULL
      AND json_extract(${data}, '$.guestShare') IS NULL
      AND json_extract(${data}, '$.handoff') IS NULL
      AND json_extract(${data}, '$.rollbackRequestId') IS NULL
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
        WHERE thread_id = ${id} AND status IN ('preparing', 'queued', 'starting', 'running', 'waiting'))
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests
        WHERE thread_id = ${id} AND status = 'pending')
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_nodes
        INDEXED BY orchestration_v2_projection_nodes_live_idx
        WHERE thread_id = ${id} AND status IN ('pending', 'starting', 'running', 'waiting'))
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items
        INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
        WHERE thread_id = ${id} AND status IN ('pending', 'running', 'waiting'))
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE thread_id = ${id} AND CASE WHEN json_valid(payload_json)
          THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0 ELSE 0 END)
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${id} AND status IN ('pending', 'running'))
    `;
  };

  const eligible = (id: string) => sql`
    SELECT 1
    FROM orchestration_v2_projection_threads child
    JOIN orchestration_v2_projection_threads parent
      ON parent.thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
    JOIN orchestration_v2_projection_subagents task
      ON task.subagent_id = json_extract(child.payload_json, '$.forkedFrom.nodeId')
      AND task.thread_id = parent.thread_id AND task.child_thread_id = child.thread_id
    JOIN orchestration_v2_projection_runs owner
      ON owner.thread_id = parent.thread_id AND owner.run_id = task.run_id
    JOIN orchestration_v2_projection_turn_items card
      INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
      ON card.thread_id = parent.thread_id AND card.node_id = task.subagent_id
    WHERE child.thread_id = ${id}
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_metadata
        WHERE projection_name = ${subagentPruneMark(id)})
      AND json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
      AND json_extract(child.payload_json, '$.createdBy') = 'agent'
      AND json_extract(child.payload_json, '$.historyOrigin') IS NULL
      AND json_extract(child.payload_json, '$.lineage.rootThreadId') = json_extract(parent.payload_json, '$.lineage.rootThreadId')
      AND json_extract(child.payload_json, '$.workflowRun') IS NULL
      AND json_extract(child.payload_json, '$.delegatedFrom') IS NULL
      AND json_extract(parent.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      AND ${idle("child")} AND ${idle("parent")}
      AND owner.status = 'completed' AND owner.completed_at <= ${cutoff}
      AND task.status = 'completed' AND task.completed_at <= ${cutoff} AND task.updated_at <= ${cutoff}
      AND json_extract(task.payload_json, '$.workflow') IS NULL
      AND card.type = 'subagent' AND card.status = 'completed' AND card.run_id = owner.run_id
      AND card.updated_at <= ${cutoff}
      AND json_extract(card.payload_json, '$.subagentId') = task.subagent_id
      AND json_extract(card.payload_json, '$.childThreadId') = child.thread_id
      AND json_extract(card.payload_json, '$.prompt') = json_extract(task.payload_json, '$.prompt')
      AND json_extract(card.payload_json, '$.result') = json_extract(task.payload_json, '$.result')
      AND json_type(task.payload_json, '$.result') = 'text'
      AND length(trim(json_extract(task.payload_json, '$.result'))) > 0
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents
        WHERE thread_id = parent.thread_id AND (status IN ('idle', 'pending', 'running', 'waiting')
          OR completion_delivery_state IN ('pending', 'claimed')))
      -- Only a single delegation to a leaf. Follow-ups can reuse a task or its child thread.
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents
        WHERE thread_id = child.thread_id OR (child_thread_id = child.thread_id AND subagent_id <> task.subagent_id))
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages
        WHERE thread_id = child.thread_id AND (streaming OR updated_at > ${cutoff}
          OR (role = 'user' AND json_extract(payload_json, '$.createdBy') IS NOT 'agent')))
      AND (SELECT COUNT(*) FROM orchestration_v2_projection_messages
        WHERE thread_id = child.thread_id AND role = 'user') <= 1
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items
        WHERE thread_id = child.thread_id AND type = 'user_message'
          AND json_extract(payload_json, '$.createdBy') IS NOT 'agent')
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_turns
        WHERE thread_id = child.thread_id AND (status <> 'completed' OR completed_at > ${cutoff}))
      AND (
        (task.origin = 'provider_native' AND json_extract(child.payload_json, '$.creationSource') = 'provider'
          AND task.completion_delivery_state IS NULL
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = child.thread_id)
          AND (SELECT COUNT(*) FROM orchestration_v2_projection_provider_turns WHERE thread_id = child.thread_id) <= 1)
        OR (task.origin = 'app_owned' AND json_extract(child.payload_json, '$.creationSource') = 'mcp'
          AND task.completion_delivery_state IN ('acknowledged', 'delivered', 'disposed')
          AND (SELECT COUNT(*) FROM orchestration_v2_projection_runs WHERE thread_id = child.thread_id) = 1
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs run
            JOIN orchestration_v2_projection_messages prompt
              ON prompt.message_id = json_extract(run.payload_json, '$.userMessageId')
              AND prompt.thread_id = run.thread_id AND prompt.role = 'user'
              AND json_extract(prompt.payload_json, '$.senderThreadId') = parent.thread_id
            JOIN orchestration_v2_projection_context_transfers result
              ON result.source_thread_id = run.thread_id AND result.target_thread_id = parent.thread_id
              AND result.type = 'subagent_result' AND result.status = 'consumed'
              AND json_extract(result.payload_json, '$.sourcePoint.runId') = run.run_id
            JOIN orchestration_v2_projection_turn_items answer
              ON answer.turn_item_id = json_extract(result.payload_json, '$.sourcePoint.turnItemId')
              AND answer.thread_id = run.thread_id AND answer.run_id = run.run_id
            WHERE run.thread_id = child.thread_id AND run.status = 'completed' AND run.completed_at <= ${cutoff}
              AND json_extract(run.payload_json, '$.delegatedTaskId') IS NULL
              AND answer.type = 'assistant_message' AND answer.status = 'completed'
              AND length(trim(json_extract(answer.payload_json, '$.text'))) > 0
              AND instr(json_extract(task.payload_json, '$.result'), json_extract(answer.payload_json, '$.text')) > 0
          ))
      )
      -- A fork can show even a deleted source, and a pending merge can still read it.
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_context_transfers
        WHERE (source_thread_id = child.thread_id OR target_thread_id = child.thread_id)
          AND (type NOT IN ('subagent_spawn', 'subagent_result') OR status <> 'consumed'))
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_context_handoffs WHERE thread_id = child.thread_id)
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads fork
        WHERE CASE WHEN json_valid(fork.payload_json) THEN json_extract(fork.payload_json, '$.lineage.rootThreadId') END
          = json_extract(child.payload_json, '$.lineage.rootThreadId')
          AND json_extract(fork.payload_json, '$.forkedFrom.threadId') = child.thread_id)
      -- A reconnect must take a snapshot before it can replay any discarded work.
      AND NOT EXISTS (SELECT 1 FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = child.thread_id
          AND sequence > COALESCE((SELECT last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}), 0))
      AND (SELECT SUM(item_count) FROM orchestration_v2_projection_turn_item_counts
        WHERE thread_id = child.thread_id) <= ${MAX_ITEMS}
      AND (SELECT SUM(octet_length(payload_json)) <= ${MAX_BYTES} AND MAX(updated_at) <= ${cutoff}
        FROM orchestration_v2_projection_turn_items WHERE thread_id = child.thread_id)
  `;

  // Keep user-visible output, interactions and referenced items. A result transfer can
  // point at a commentary message even when a later message exists.
  const discardable = (id: string) => sql`
    WHERE thread_id = ${id} AND status = 'completed' AND inline_work_output = 0
      AND parent_item_id IS NULL
      AND (type IN ('command_execution', 'reasoning', 'dynamic_tool', 'file_search', 'web_search')
        OR (type = 'assistant_message' AND json_extract(payload_json, '$.phase') = 'commentary'
          AND json_extract(payload_json, '$.delivery') IS NULL
          AND json_extract(payload_json, '$.attachments[0]') IS NULL
          AND ordinal < (SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${id} AND type = 'assistant_message')))
      AND turn_item_id NOT IN (SELECT parent_item_id FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${id} AND parent_item_id IS NOT NULL)
      AND turn_item_id NOT IN (SELECT item_id FROM mcp_app_model_context WHERE thread_id = ${id})
      AND turn_item_id NOT IN (SELECT json_extract(payload_json, '$.sourcePoint.turnItemId')
        FROM orchestration_v2_projection_context_transfers WHERE source_thread_id = ${id}
          AND json_extract(payload_json, '$.sourcePoint.turnItemId') IS NOT NULL)
  `;

  // The maintenance pass owns the span for these per-child transactions.
  const prune = Effect.fnUntraced(function* (id: string) {
    if ((yield* eligible(id)).length === 0) return 0;
    const removed = yield* sql<{
      turn_item_id: string;
      node_id: string | null;
      message_id: string | null;
    }>`
      DELETE FROM orchestration_v2_projection_turn_items
      ${discardable(id)}
      RETURNING turn_item_id, node_id,
        CASE WHEN type = 'assistant_message' THEN json_extract(payload_json, '$.messageId') END AS message_id
    `;
    if (removed.length === 0) return 0;
    const messages = removed.flatMap((row) => row.message_id ?? []);
    const nodes = removed.flatMap((row) => row.node_id ?? []);
    const positions = yield* sql`DELETE FROM orchestration_v2_turn_item_positions
      WHERE thread_id = ${id} AND turn_item_id IN ${sql.in(removed.map((row) => row.turn_item_id))}
      RETURNING 1`;
    let purged = removed.length + positions.length;
    if (messages.length > 0) {
      const deleted = yield* sql`DELETE FROM orchestration_v2_projection_messages
        WHERE thread_id = ${id} AND role = 'assistant' AND message_id IN ${sql.in(messages)}
          AND json_extract(payload_json, '$.attachments[0]') IS NULL
          AND message_id NOT IN (SELECT json_extract(payload_json, '$.messageId')
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${id} AND type IN ('user_message', 'assistant_message')
              AND json_extract(payload_json, '$.messageId') IS NOT NULL)
        RETURNING 1`;
      purged += deleted.length;
    }
    if (nodes.length > 0) {
      const deleted = yield* sql`DELETE FROM orchestration_v2_projection_nodes
        WHERE thread_id = ${id} AND node_id IN ${sql.in(nodes)}
          AND kind IN ('tool_call', 'reasoning', 'assistant_message') AND node_id <> root_node_id
          AND runtime_request_id IS NULL AND checkpoint_scope_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads
            WHERE owner_node_id = orchestration_v2_projection_nodes.node_id)
          AND node_id NOT IN (
            SELECT parent_node_id FROM orchestration_v2_projection_nodes WHERE thread_id = ${id} AND parent_node_id IS NOT NULL
            UNION ALL SELECT node_id FROM orchestration_v2_projection_turn_items WHERE thread_id = ${id} AND node_id IS NOT NULL
            UNION ALL SELECT node_id FROM orchestration_v2_projection_messages WHERE thread_id = ${id} AND node_id IS NOT NULL
            UNION ALL SELECT node_id FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ${id}
            UNION ALL SELECT node_id FROM orchestration_v2_projection_provider_turns WHERE thread_id = ${id}
            UNION ALL SELECT node_id FROM orchestration_v2_projection_plans WHERE thread_id = ${id}
            UNION ALL SELECT node_id FROM orchestration_v2_projection_checkpoints WHERE thread_id = ${id}
            UNION ALL SELECT node_id FROM orchestration_v2_projection_checkpoint_scopes WHERE thread_id = ${id}
          )
        RETURNING 1`;
      purged += deleted.length;
    }
    // No event advances the child's cursor. A client at the old head needs a new snapshot.
    yield* sql`
      INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
      SELECT ${subagentPruneMark(id)}, ${ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
        COALESCE(MAX(sequence), 0), ${DateTime.formatIso(now)}
      FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${id}
    `;
    return purged;
  });

  let after = "";
  let total = 0;
  for (;;) {
    // Match the partial index from migration 079 and page by key, including skipped rows.
    const page = yield* sql<{ thread_id: string; updated_at: string }>`
      SELECT thread_id, updated_at
      FROM orchestration_v2_projection_threads child
        INDEXED BY orchestration_v2_projection_threads_subagent_result_idx
      WHERE CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
        AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
        AND json_extract(payload_json, '$.forkedFrom.type') = 'node'
        ELSE 0 END
        AND thread_id > ${after}
      ORDER BY thread_id LIMIT ${PAGE_SIZE}
    `.pipe(NodeSqliteClient.readOnly);
    yield* betweenPages;
    for (const child of page) {
      after = child.thread_id;
      if (child.updated_at > cutoff) continue;
      const candidate = yield* sql`
        ${eligible(after)} AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items ${discardable(after)}
        )
      `.pipe(NodeSqliteClient.readOnly);
      yield* betweenPages;
      if (candidate.length === 0) continue;
      total += yield* sql.withTransaction(prune(after));
      yield* betweenPages;
    }
    if (page.length < PAGE_SIZE) return total;
  }
});
