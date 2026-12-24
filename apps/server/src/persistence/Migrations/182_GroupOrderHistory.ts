import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_group_origin_idx
    ON orchestration_v2_projection_runs(thread_id, julianday(requested_at), ordinal)
  `;

  yield* sql`ALTER TABLE orchestration_v2_projection_provider_sessions ADD COLUMN last_error_hash TEXT`;
  yield* sql`
    CREATE TABLE orchestration_v2_projection_session_errors (
      history_id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, provider_instance_id TEXT NOT NULL,
      changed_at TEXT NOT NULL, error_hash TEXT, event_sequence INTEGER
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_session_errors_thread_idx
    ON orchestration_v2_projection_session_errors(thread_id, provider_instance_id, history_id, changed_at, event_sequence)
  `;
  const sessions = yield* sql<{ id: string; message: string }>`
    SELECT provider_session_id AS id, json_extract(payload_json, '$.lastError') AS message
    FROM orchestration_v2_projection_provider_sessions
    WHERE json_valid(payload_json) AND json_type(payload_json, '$.lastError') = 'text'
  `;
  const digest = yield* Digest.Digest;
  const encoder = new TextEncoder();
  const hash = (message: string) => digest.digestHex(Digest.sha256, encoder.encode(message));
  const writes = [];
  for (const { id, message } of sessions) {
    writes.push(sql`
      UPDATE orchestration_v2_projection_provider_sessions SET last_error_hash = ${yield* hash(message)}
      WHERE provider_session_id = ${id}
    `);
  }
  if (writes.length) yield* sql.batch(writes.splice(0));
  // Session errors only affect historical ordering for usage-limit failures.
  // An attachment may bind an older session, and a detach can expose another.
  const limitedThreads = sql`
    SELECT DISTINCT thread_id FROM orchestration_v2_projection_turn_items
    WHERE type = 'error' AND status = 'failed'
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.failure.class') = 'usage_limit' ELSE 0 END
  `;
  const sources = sql`
    limited AS (${limitedThreads}), shared AS (
      SELECT thread_id, provider_session_id FROM orchestration_v2_projection_provider_session_bindings
      WHERE thread_id IN (SELECT thread_id FROM limited)
    ), streams(thread_id, stream_id) AS (
      SELECT thread_id, thread_id FROM limited
      UNION
      SELECT shared.thread_id, peer.thread_id FROM shared
      JOIN orchestration_v2_projection_provider_session_bindings peer USING(provider_session_id)
      UNION
      SELECT shared.thread_id, session.thread_id FROM shared
      JOIN orchestration_v2_projection_provider_sessions session USING(provider_session_id)
      WHERE session.thread_id IS NOT NULL
    )
  `;
  // The snapshot is valid from the first event after upgrade, even if the clock moved back.
  const [migration] = yield* sql<{
    at: string;
    nextSequence: number;
  }>`SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS at, COALESCE(MAX(sequence), 0) + 1 AS nextSequence
     FROM orchestration_events`;
  // A gap can hide a provider switch or a shared session update, even with a retained error.
  yield* sql`ALTER TABLE orchestration_v2_projection_threads ADD COLUMN session_history_since_json TEXT`;
  yield* sql`
    WITH ${sources}, incomplete AS MATERIALIZED (
      SELECT stream_id FROM (SELECT DISTINCT stream_id FROM streams) source
      WHERE (SELECT COUNT(*) <> COALESCE(MAX(stream_version) + 1, 1) FROM orchestration_events
             WHERE aggregate_kind = 'thread' AND stream_id = source.stream_id)
    )
    UPDATE orchestration_v2_projection_threads AS t
    SET session_history_since_json = json_array(${migration!.at}, ${migration!.nextSequence})
    WHERE t.deleted_at IS NULL AND t.thread_id IN (
      SELECT thread_id FROM streams JOIN incomplete USING(stream_id)
    )
  `;
  const changes = yield* sql<{
    thread_id: string;
    sequence: number | null;
    instance: string;
    id: string;
    at: string;
    updated: string;
    kind: string;
    message: string | null;
  }>`
    WITH ${sources}, events AS MATERIALIZED (
      SELECT e.stream_id AS thread_id, e.sequence, e.occurred_at AS occurred,
        COALESCE(json_extract(e.payload_json, '$.providerInstanceId'), detached.provider_instance_id) AS instance,
        COALESCE(json_extract(e.payload_json, '$.id'), json_extract(e.payload_json, '$.providerSessionId')) AS id,
        COALESCE(json_extract(e.payload_json, '$.updatedAt'), e.occurred_at) AS updated,
        e.event_type AS kind,
        CASE WHEN json_type(e.payload_json, '$.lastError') = 'text' THEN json_extract(e.payload_json, '$.lastError') END AS message
      FROM orchestration_events e INDEXED BY idx_orchestration_events_agent_stream_sequence
      LEFT JOIN orchestration_v2_projection_provider_sessions detached
        ON detached.provider_session_id = CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json, '$.providerSessionId') END
      WHERE e.application_event_version = 2 AND e.aggregate_kind = 'thread'
        AND e.event_type IN ('provider-session.attached','provider-session.updated','provider-session.detached')
        AND json_valid(e.payload_json) AND e.stream_id IN (SELECT stream_id FROM streams)
    ), targets AS (
      SELECT thread_id, id, MIN(sequence) AS first_binding FROM (
        SELECT thread_id, id, sequence FROM events WHERE kind <> 'provider-session.updated'
        UNION ALL
        SELECT thread_id, provider_session_id, NULL FROM orchestration_v2_projection_provider_session_bindings
      ) WHERE thread_id IN (SELECT thread_id FROM limited) GROUP BY thread_id, id
    ), updates AS (
      -- Changes to a shared session affect all bindings. Only its own stream can attach or detach a thread.
      SELECT t.thread_id, e.sequence, e.occurred, e.instance, e.id, e.updated,
        CASE WHEN t.thread_id = e.thread_id THEN e.kind ELSE 'provider-session.updated' END AS kind, e.message
      FROM targets t JOIN events e ON e.id = t.id
      LEFT JOIN events first ON first.sequence = t.first_binding
      WHERE (e.kind <> 'provider-session.detached' OR t.thread_id = e.thread_id)
        AND (first.kind IS NOT 'provider-session.attached' OR e.sequence >= t.first_binding)
      UNION ALL
      SELECT b.thread_id, NULL, ${migration!.at}, s.provider_instance_id, s.provider_session_id,
        s.updated_at, 'snapshot',
        CASE WHEN json_type(s.payload_json, '$.lastError') = 'text' THEN json_extract(s.payload_json, '$.lastError') END
      FROM orchestration_v2_projection_provider_session_bindings b
      JOIN orchestration_v2_projection_provider_sessions s USING(provider_session_id)
      WHERE json_valid(s.payload_json) AND b.thread_id IN (
        SELECT thread_id FROM limited UNION
        SELECT binding.thread_id FROM orchestration_v2_projection_provider_session_bindings binding
        JOIN orchestration_v2_projection_provider_sessions USING(provider_session_id)
        WHERE last_error_hash IS NOT NULL
      )
    )
    SELECT thread_id, sequence, instance, id, strftime('%Y-%m-%dT%H:%M:%fZ', occurred) AS at, updated, kind, message
    FROM updates WHERE instance IS NOT NULL AND id IS NOT NULL AND julianday(occurred) IS NOT NULL
      AND EXISTS (SELECT 1 FROM orchestration_v2_projection_threads t
                  WHERE t.thread_id = updates.thread_id AND t.deleted_at IS NULL)
    -- Replay in commit order, then put the effective current binding first among the snapshots.
    ORDER BY thread_id, instance, sequence NULLS LAST, updated DESC, id DESC
  `;
  const bound = new Map<string, (typeof changes)[number]>();
  const detached = new Set<string>();
  let previous: (typeof changes)[number] | undefined;
  let lastError: string | null = null;
  let lastChangeAt = "";
  for (const change of changes) {
    if (change.thread_id !== previous?.thread_id || change.instance !== previous.instance) {
      bound.clear();
      detached.clear();
      lastError = null;
      lastChangeAt = "";
    } else if (change.kind === "snapshot" && previous.kind === "snapshot") {
      continue;
    }
    previous = change;
    if (change.kind === "snapshot") {
      bound.clear();
      detached.clear();
    }
    if (change.kind === "provider-session.detached") {
      detached.add(change.id);
      bound.delete(change.id);
    } else {
      if (change.kind === "provider-session.attached") detached.delete(change.id);
      if (detached.has(change.id)) continue;
      bound.set(change.id, change);
    }
    let latest: typeof change | undefined;
    for (const session of bound.values()) {
      if (
        !latest ||
        session.updated > latest.updated ||
        (session.updated === latest.updated && session.id > latest.id)
      )
        latest = session;
    }
    const message = latest?.message ?? null;
    if (message === lastError && change.at >= lastChangeAt) continue;
    lastError = message;
    lastChangeAt = change.at;
    writes.push(sql`
      INSERT INTO orchestration_v2_projection_session_errors (thread_id, provider_instance_id, changed_at, error_hash, event_sequence) VALUES
        (${change.thread_id}, ${change.instance}, ${change.at}, ${message === null ? null : yield* hash(message)}, ${change.sequence ?? migration!.nextSequence})
    `);
    if (writes.length >= 256) yield* sql.batch(writes.splice(0));
  }
  if (writes.length) yield* sql.batch(writes);

  yield* sql`ALTER TABLE orchestration_v2_projection_threads ADD COLUMN provider_selections_json TEXT`;
  // Thread snapshots can still identify the selected provider after a switch event is pruned.
  yield* sql`
    WITH snapshots AS (
      SELECT stream_id, sequence, occurred_at, json_extract(payload_json, '$.providerInstanceId') AS instance
      FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND stream_id IN (SELECT thread_id FROM orchestration_v2_projection_session_errors)
        AND event_type GLOB 'thread.*' AND json_valid(payload_json)
        AND json_type(payload_json, '$.providerInstanceId') = 'text'
    ), changes AS (
      SELECT *, LAG(instance) OVER (PARTITION BY stream_id ORDER BY sequence) AS previous FROM snapshots
    ), history AS (
      SELECT stream_id, json_group_array(json_array(occurred_at, instance, sequence) ORDER BY sequence) AS selections
      FROM changes WHERE instance IS NOT previous GROUP BY stream_id
    )
    -- A mismatch proves we missed a switch, even if the retained stream has no gaps.
    UPDATE orchestration_v2_projection_threads AS t SET provider_selections_json = CASE
      WHEN json_extract(history.selections, '$[#-1][1]') IS t.provider_instance_id THEN history.selections
      ELSE json_insert(history.selections, '$[#]', json_array(${migration!.at}, t.provider_instance_id, ${migration!.nextSequence}))
    END, session_history_since_json = CASE
      WHEN json_extract(history.selections, '$[#-1][1]') IS t.provider_instance_id THEN t.session_history_since_json
      ELSE json_array(${migration!.at}, ${migration!.nextSequence})
    END
    FROM history WHERE t.thread_id = history.stream_id
      AND (json_array_length(history.selections) > 1 OR json_extract(history.selections, '$[0][1]') IS NOT t.provider_instance_id)
  `;

  // Keep group and creation fields alongside the delegation fields from 138
  // so the subscriber can skip older rows without reading their payloads.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_active_shell_idx`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_active_shell_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      project_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.workflowStep') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.title') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END,
      created_at,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.activeOrderKey') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.activeOrderAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.unsettledAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
      CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_group_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END, archived_at
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END IS NOT NULL
  `;

  // Most threads can seek the last eligible request by time. Mark exceptions
  // once so ordinary shell reads never scan a thread's pre-formation history.
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN request_out_of_order INTEGER`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_out_of_order_idx
    ON orchestration_v2_projection_runs(thread_id) WHERE request_out_of_order = 1
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_runs_check_order
    AFTER INSERT ON orchestration_v2_projection_runs
    WHEN EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = new.thread_id AND julianday(requested_at) > julianday(new.requested_at)
    ) OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = new.thread_id AND ordinal > new.ordinal
    )
    BEGIN
      UPDATE orchestration_v2_projection_runs SET request_out_of_order = 1 WHERE run_id = new.run_id;
    END
  `;

  // A failed compaction can surface a silent run. Any later root error can
  // supersede a usage-limit failure on the same run.
  yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN failed_sequence INTEGER`;
  yield* sql`
    WITH affected AS MATERIALIZED (
      SELECT thread_id FROM orchestration_v2_projection_turn_items
      WHERE type = 'compaction' AND status = 'failed'
      UNION ${limitedThreads}
    ), items AS (
      SELECT stream_id, sequence, json_extract(payload_json, '$.id') AS item_id,
        json_extract(payload_json, '$.runId') AS run_id, json_extract(payload_json, '$.type') AS type,
        json_extract(payload_json, '$.status') AS status
      FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND stream_id IN (SELECT thread_id FROM affected)
        AND event_type = 'turn-item.updated' AND json_valid(payload_json)
        AND json_extract(payload_json, '$.type') IN ('compaction', 'error')
    ), changes AS (
      SELECT *, LAG(status) OVER events AS previous_status, LAG(run_id) OVER events AS previous_run_id,
        LAG(type) OVER events AS previous_type
      FROM items
      WINDOW events AS (PARTITION BY stream_id, item_id ORDER BY sequence)
    ), failures AS (
      SELECT stream_id, item_id, run_id, type, MAX(sequence) AS failed_sequence FROM changes
      WHERE status = 'failed' AND (previous_status IS NOT 'failed' OR previous_run_id IS NOT run_id OR previous_type IS NOT type)
        -- After pruning, the first retained failure might just repeat an earlier one.
        AND (previous_status IS NOT NULL OR stream_id IN (
          SELECT stream_id FROM orchestration_events
          WHERE aggregate_kind = 'thread' AND stream_id IN (SELECT thread_id FROM affected)
          GROUP BY stream_id HAVING COUNT(*) = MAX(stream_version) + 1
        ))
      GROUP BY stream_id, item_id, run_id, type
    )
    UPDATE orchestration_v2_projection_turn_items AS item
    SET failed_sequence = failures.failed_sequence
    FROM failures
    WHERE item.turn_item_id = failures.item_id AND item.thread_id = failures.stream_id
      AND item.run_id IS failures.run_id AND item.type = failures.type AND item.status = 'failed'
  `;

  // After pruning, a retained update proves the run existed by that sequence,
  // but cannot rule it out at earlier group formations.
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN created_sequence INTEGER`;
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN completed_sequence INTEGER`;
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN dispatched_sequence INTEGER`;
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN completion_observed_sequence INTEGER`;
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN observed_sequence INTEGER`;
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN queue_hold_unknown_until TEXT`;
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN queue_holds_json TEXT`;
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN queue_moves_json TEXT`;
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN prior_completions_json TEXT`;
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN prior_dispatches_json TEXT`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_holds_idx
    ON orchestration_v2_projection_runs(thread_id) WHERE queue_holds_json IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_prior_completions_idx
    ON orchestration_v2_projection_runs(thread_id) WHERE prior_completions_json IS NOT NULL
  `;
  // With no events left, the current hold state says nothing about earlier visibility.
  // Retained events below narrow or clear this interval.
  yield* sql`
    UPDATE orchestration_v2_projection_runs
    SET queue_hold_unknown_until = ${migration!.at}, observed_sequence = ${migration!.nextSequence}
    WHERE json_valid(payload_json) AND json_extract(payload_json, '$.queueHeld') IS NOT NULL
  `;
  // Recover commit order, queue positions, holds and completions in one pass.
  yield* sql`
    WITH changes AS (
      SELECT stream_id, sequence, occurred_at, event_type, json_extract(payload_json, '$.id') AS run_id,
        json_extract(payload_json, '$.ordinal') AS ordinal,
        json_extract(payload_json, '$.status') AS status,
        strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(payload_json, '$.completedAt')) AS completed_at,
        json_extract(payload_json, '$.queueHeld') AS held
      FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND stream_id IN (SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs)
        AND event_type IN ('run.created', 'run.updated') AND json_valid(payload_json)
    ), transitions AS (
      -- A blanket resume also touches never-held prompts. Only a retained
      -- hold proves a later update released one.
      SELECT *, status = 'queued' AND held IS 1 AS is_held,
        LAG(sequence) OVER events AS previous_sequence,
        LAG(status = 'queued' AND held IS 1, 1, 0) OVER events AS was_held,
        LAG(ordinal) OVER events AS previous_ordinal,
        LAG(status) OVER events AS previous_status,
        LAG(completed_at) OVER events AS previous_end
      FROM changes
      WINDOW events AS (PARTITION BY stream_id, run_id ORDER BY sequence)
    ), attempts AS (
      -- Later metadata updates can repeat the same completion.
      SELECT *, MAX(sequence) FILTER (WHERE completed_at IS NOT previous_end OR status IS NOT previous_status)
        OVER (PARTITION BY stream_id, run_id ORDER BY sequence ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
        AS previous_completion_sequence
      FROM transitions
    ), history AS (
      SELECT stream_id, run_id,
        MIN(sequence) FILTER (WHERE event_type = 'run.created') AS created_sequence,
        MAX(sequence) FILTER (WHERE (previous_status = 'queued' AND status = 'starting')
          OR (event_type = 'run.created' AND status IN ('starting', 'preparing', 'running'))) AS dispatched_sequence,
        MAX(sequence) FILTER (WHERE status = 'queued') AS queued_sequence,
        MAX(sequence) FILTER (WHERE completed_at IS NOT NULL AND
          (completed_at IS NOT previous_end OR status IS NOT previous_status)) AS completed_sequence,
        MIN(sequence) AS observed_sequence,
        MAX(occurred_at) FILTER (WHERE previous_sequence IS NULL AND event_type = 'run.updated'
          AND held IS NOT NULL) AS unknown_until,
        NULLIF(json_group_array(json_array(occurred_at, is_held, sequence) ORDER BY sequence)
          FILTER (WHERE is_held <> was_held), '[]') AS holds,
        NULLIF(json_group_array(json_array(occurred_at, previous_ordinal, sequence) ORDER BY sequence)
          FILTER (WHERE ordinal > previous_ordinal), '[]') AS moves,
        NULLIF(json_group_array(json_array(occurred_at, previous_status, previous_end, sequence, (
          SELECT e.sequence FROM orchestration_events e WHERE e.sequence = previous_completion_sequence
            AND (e.event_type = 'run.created' OR julianday(e.occurred_at) = julianday(previous_end))
        ), previous_completion_sequence) ORDER BY sequence)
          FILTER (WHERE previous_end IS NOT NULL AND previous_status <> 'rolled_back'
            AND (status IN ('preparing', 'rolled_back')
              OR (previous_status = 'completed' AND status = 'interrupted'))), '[]') AS completions
      FROM attempts GROUP BY stream_id, run_id
    ), prompts AS (
      SELECT stream_id, sequence, occurred_at, json_extract(payload_json, '$.id') AS item_id,
        json_extract(payload_json, '$.runId') AS run_id, json_extract(payload_json, '$.startedAt') AS started_at
      FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND stream_id IN (
          -- Only recovery puts a dispatched run back in the queue. Its preceding event may be pruned.
          SELECT stream_id FROM transitions
          WHERE event_type = 'run.updated' AND is_held AND previous_status IS NOT 'queued'
        )
        AND event_type = 'turn-item.updated' AND json_valid(payload_json)
        AND json_extract(payload_json, '$.type') = 'user_message'
    ), prompt_changes AS (
      -- Dispatch commits the prompt start and run update together. A later edit
      -- that repeats startedAt cannot establish the original dispatch sequence.
      SELECT *, LAG(run_id) OVER events AS previous_run_id, LAG(started_at) OVER events AS dispatched,
        LAG(CASE WHEN julianday(occurred_at) = julianday(started_at) THEN sequence END) OVER events AS dispatched_sequence
      FROM prompts
      WINDOW events AS (PARTITION BY stream_id, item_id ORDER BY sequence)
    ), dispatches AS (
      SELECT stream_id, run_id,
        json_group_array(json_array(dispatched, occurred_at, sequence, dispatched_sequence) ORDER BY sequence) AS intervals
      FROM prompt_changes WHERE previous_run_id = run_id AND dispatched IS NOT NULL AND started_at IS NULL
      GROUP BY stream_id, run_id
    )
    UPDATE orchestration_v2_projection_runs AS run
    SET created_sequence = history.created_sequence, observed_sequence = history.observed_sequence,
      dispatched_sequence = CASE WHEN history.dispatched_sequence > COALESCE(history.queued_sequence, 0)
        THEN history.dispatched_sequence END,
      -- A checkpoint proves completion by its own commit, but cannot date the original event.
      completion_observed_sequence = CASE WHEN run.completed_at IS NOT NULL
        AND julianday(completion.occurred_at) <> julianday(run.completed_at)
        AND julianday(json_extract(completion.payload_json, '$.completedAt')) = julianday(run.completed_at)
        AND json_extract(completion.payload_json, '$.status') = run.status THEN completion.sequence END,
      completed_sequence = CASE WHEN run.completed_at IS NOT NULL
        AND (completion.event_type = 'run.created' OR julianday(completion.occurred_at) = julianday(run.completed_at))
        THEN completion.sequence END,
      queue_hold_unknown_until = history.unknown_until, queue_holds_json = history.holds, queue_moves_json = history.moves,
      prior_completions_json = history.completions, prior_dispatches_json = dispatches.intervals
    FROM history LEFT JOIN dispatches ON dispatches.stream_id = history.stream_id AND dispatches.run_id = history.run_id
    LEFT JOIN orchestration_events completion ON completion.sequence = history.completed_sequence
    WHERE run.thread_id = history.stream_id AND run.run_id = history.run_id
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_runs SET request_out_of_order = 1
    WHERE run_id IN (
      SELECT run_id FROM (
        SELECT run_id, COALESCE(created_sequence, observed_sequence) AS known_sequence, julianday(requested_at) AS at,
          MAX(COALESCE(created_sequence, observed_sequence)) OVER (PARTITION BY thread_id ORDER BY ordinal ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous_sequence,
          LAG(julianday(requested_at)) OVER (PARTITION BY thread_id ORDER BY ordinal) AS previous
        FROM orchestration_v2_projection_runs
      ) WHERE at < previous OR known_sequence < previous_sequence
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_known_sequence_idx
    ON orchestration_v2_projection_runs(thread_id, COALESCE(created_sequence, observed_sequence), ordinal)
  `;
}).pipe(Effect.provide(NodeCrypto.layerDigest));
