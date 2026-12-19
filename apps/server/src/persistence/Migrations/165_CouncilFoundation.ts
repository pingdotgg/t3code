import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE council_sessions (
      session_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      host_thread_id TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('ask', 'backforth', 'handoff', 'loop')),
      status TEXT NOT NULL CHECK (status IN ('created', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled')),
      title TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
      failure_reason TEXT,
      idempotency_key TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX council_sessions_project_updated_idx
    ON council_sessions(project_id, updated_at DESC, session_id)
  `;
  yield* sql`
    CREATE INDEX council_sessions_host_thread_idx
    ON council_sessions(host_thread_id, updated_at DESC, session_id)
  `;
  yield* sql`
    CREATE INDEX council_sessions_status_updated_idx
    ON council_sessions(status, updated_at DESC, session_id)
  `;
  yield* sql`
    CREATE UNIQUE INDEX council_sessions_project_idempotency_key_idx
    ON council_sessions(project_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL
  `;

  yield* sql`
    CREATE TABLE council_participants (
      participant_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES council_sessions(session_id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('host', 'reviewer', 'builder', 'inspector')),
      provider_instance_id TEXT,
      model_id TEXT,
      thread_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'running', 'completed', 'failed', 'cancelled')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (session_id, participant_id)
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX council_participants_single_host_idx
    ON council_participants(session_id)
    WHERE role = 'host'
  `;
  yield* sql`
    CREATE INDEX council_participants_session_idx
    ON council_participants(session_id, created_at, participant_id)
  `;
  yield* sql`
    CREATE INDEX council_participants_thread_idx
    ON council_participants(thread_id)
    WHERE thread_id IS NOT NULL
  `;

  // Composite FK prevents cross-session participant references at the database boundary.
  yield* sql`
    CREATE TABLE council_messages (
      message_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES council_sessions(session_id) ON DELETE CASCADE,
      participant_id TEXT NOT NULL,
      round INTEGER NOT NULL CHECK (round >= 0),
      content TEXT NOT NULL,
      metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
      created_at TEXT NOT NULL,
      FOREIGN KEY (session_id, participant_id)
        REFERENCES council_participants(session_id, participant_id)
        ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX council_messages_session_order_idx
    ON council_messages(session_id, created_at, message_id)
  `;
  yield* sql`
    CREATE INDEX council_messages_session_round_idx
    ON council_messages(session_id, round, created_at, message_id)
  `;

  yield* sql`
    CREATE TABLE council_findings (
      finding_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES council_sessions(session_id) ON DELETE CASCADE,
      participant_id TEXT,
      severity TEXT NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
      path TEXT,
      evidence TEXT NOT NULL,
      proposed_fix TEXT NOT NULL,
      disposition TEXT NOT NULL CHECK (disposition IN ('pending', 'accepted', 'rejected', 'deferred')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (session_id, participant_id)
        REFERENCES council_participants(session_id, participant_id)
        ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX council_findings_session_filter_idx
    ON council_findings(session_id, severity, disposition, created_at, finding_id)
  `;
  yield* sql`
    CREATE INDEX council_findings_session_created_idx
    ON council_findings(session_id, created_at, finding_id)
  `;

  yield* sql`
    CREATE TABLE council_events (
      event_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES council_sessions(session_id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL CHECK (sequence >= 1),
      event_type TEXT NOT NULL CHECK (event_type IN (
        'session.created',
        'session.status_changed',
        'participant.created',
        'participant.status_changed',
        'message.created',
        'finding.created',
        'finding.disposition_changed'
      )),
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      occurred_at TEXT NOT NULL,
      UNIQUE (session_id, sequence)
    )
  `;
});
