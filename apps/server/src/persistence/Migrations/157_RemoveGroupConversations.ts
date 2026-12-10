import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface StoredHandoff {
  readonly history?: { readonly messages?: ReadonlyArray<Record<string, unknown>> };
}

// A peer's reply was stored as input with its speaker beside it. Without the speaker it would
// read as the user's words, so it goes back to being an assistant message.
function withoutPeerReplies(payloadJson: string): string | undefined {
  const handoff = JSON.parse(payloadJson) as StoredHandoff;
  const messages = handoff.history?.messages;
  if (!messages?.some((message) => message.kind === "peer_reply")) return undefined;
  return JSON.stringify({
    ...handoff,
    history: {
      ...handoff.history,
      messages: messages.map(({ speaker: _speaker, ...message }) =>
        message.kind === "peer_reply"
          ? { ...message, role: "assistant", kind: "assistant_message" }
          : message,
      ),
    },
  });
}

// Group conversations are gone, and `thread.group` now holds a sidebar group. Their state, events
// and pending effects are deleted. What was said stays: a seat is an ordinary side chat, and words
// published on the hosting thread become messages without a run, as imported history is.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    DELETE FROM orchestration_v2_effect_outbox
    WHERE effect_type IN ('thread-group.deliver', 'thread-group.stop-seats')
  `;

  yield* sql`
    CREATE TEMP TABLE group_conversation_threads AS
    SELECT thread_id
    FROM orchestration_v2_projection_threads
    WHERE instr(payload_json, '"seats"') > 0
      AND json_valid(payload_json)
      AND json_type(payload_json, '$.group.seats') = 'array'
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_remove(payload_json, '$.group')
    WHERE thread_id IN (SELECT thread_id FROM group_conversation_threads)
  `;

  // A wake that told the hosting thread a member had replied.
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET payload_json = json_set(payload_json, '$.source.kind', 'system')
    WHERE thread_id IN (SELECT thread_id FROM group_conversation_threads)
      AND type = 'notification'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.source.kind') = 'group'
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_messages
    SET payload_json = json_set(payload_json, '$.notification.source.kind', 'system')
    WHERE thread_id IN (SELECT thread_id FROM group_conversation_threads)
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.notification.source.kind') = 'group'
  `;
  yield* sql`DROP TABLE group_conversation_threads`;

  // Runs that recorded words said elsewhere and never reached a provider.
  yield* sql`
    CREATE TEMP TABLE group_publication_runs AS
    SELECT run_id, thread_id
    FROM orchestration_v2_projection_runs
    WHERE instr(payload_json, '"publication"') > 0
      AND json_valid(payload_json)
      AND json_type(payload_json, '$.publication') = 'object'
  `;
  // Items leave the run before it is deleted, so the item-count triggers keep counting them.
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET run_id = NULL,
        payload_json = json_remove(json_set(payload_json, '$.runId', json('null')), '$.speaker')
    WHERE run_id IN (SELECT run_id FROM group_publication_runs)
      AND json_valid(payload_json)
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_messages
    SET run_id = NULL,
        payload_json = json_set(payload_json, '$.runId', json('null'))
    WHERE run_id IN (SELECT run_id FROM group_publication_runs)
      AND json_valid(payload_json)
  `;
  yield* sql`
    UPDATE orchestration_events
    SET payload_json = json_remove(json_set(payload_json, '$.runId', json('null')), '$.speaker')
    WHERE application_event_version = 2 AND aggregate_kind = 'thread'
      AND stream_id IN (SELECT thread_id FROM group_publication_runs)
      AND event_type IN ('turn-item.updated', 'message.updated')
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.runId') IN (SELECT run_id FROM group_publication_runs)
  `;
  yield* sql`
    DELETE FROM orchestration_events
    WHERE application_event_version = 2 AND aggregate_kind = 'thread'
      AND stream_id IN (SELECT thread_id FROM group_publication_runs)
      AND event_type IN ('run.created', 'run.updated')
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.id') IN (SELECT run_id FROM group_publication_runs)
  `;
  yield* sql`
    DELETE FROM orchestration_v2_projection_runs
    WHERE run_id IN (SELECT run_id FROM group_publication_runs)
  `;
  yield* sql`DROP TABLE group_publication_runs`;

  yield* sql`
    UPDATE orchestration_v2_projection_runs
    SET payload_json = json_remove(payload_json, '$.groupThrough')
    WHERE instr(payload_json, '"groupThrough"') > 0 AND json_valid(payload_json)
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_messages
    SET payload_json = json_remove(payload_json, '$.groupThrough')
    WHERE instr(payload_json, '"groupThrough"') > 0 AND json_valid(payload_json)
  `;

  const handoffs = yield* sql<{ readonly rowid: number; readonly payload_json: string }>`
    SELECT rowid, payload_json
    FROM orchestration_v2_projection_context_handoffs
    WHERE instr(payload_json, '"peer_reply"') > 0 AND json_valid(payload_json)
  `;
  for (const handoff of handoffs) {
    const payloadJson = withoutPeerReplies(handoff.payload_json);
    if (payloadJson === undefined) continue;
    yield* sql`
      UPDATE orchestration_v2_projection_context_handoffs
      SET payload_json = ${payloadJson}
      WHERE rowid = ${handoff.rowid}
    `;
  }

  // Not scoped to the threads above: migration 113 cleared groups copied into subagent threads
  // from their projections only, and their events still carry them.
  yield* sql`
    DELETE FROM orchestration_events
    WHERE application_event_version = 2 AND aggregate_kind = 'thread'
      AND event_type = 'thread.group-updated'
  `;
  yield* sql`
    UPDATE orchestration_events
    SET payload_json = json_remove(payload_json, '$.group')
    WHERE application_event_version = 2 AND aggregate_kind = 'thread'
      AND event_type LIKE 'thread.%'
      AND instr(payload_json, '"seats"') > 0
      AND json_valid(payload_json)
      AND json_type(payload_json, '$.group.seats') = 'array'
  `;
});
