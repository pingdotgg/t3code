import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS kin_session_seen (
    org_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    thread_id TEXT NOT NULL REFERENCES kin_agent_threads(thread_id) ON DELETE CASCADE,
    chat_id TEXT NOT NULL REFERENCES kin_chats(chat_id) ON DELETE CASCADE,
    wakeup_id TEXT NOT NULL,
    provider_thread_id TEXT NOT NULL,
    native_session_id TEXT NOT NULL,
    transcript_path TEXT,
    snapshot_json TEXT NOT NULL,
    compaction_started_at INTEGER,
    summary TEXT,
    summary_at INTEGER,
    compaction_usage TEXT,
    PRIMARY KEY (org_id, agent_id, chat_id),
    UNIQUE (org_id, agent_id, thread_id),
    FOREIGN KEY (org_id, agent_id) REFERENCES kin_leads(org_id, agent_id) ON DELETE CASCADE
  )`;
});
