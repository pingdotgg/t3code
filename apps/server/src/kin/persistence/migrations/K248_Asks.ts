import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS kin_asks (
    org_id TEXT NOT NULL REFERENCES kin_orgs(org_id) ON DELETE CASCADE,
    ask_id TEXT NOT NULL,
    serial INTEGER NOT NULL,
    agent_id TEXT NOT NULL,
    asker_chat_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    recipient TEXT NOT NULL CHECK (recipient IN ('person', 'owner_level')),
    chat_id TEXT NOT NULL,
    widget_id TEXT NOT NULL,
    request_key TEXT NOT NULL,
    about_json TEXT NOT NULL,
    question TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    told_at INTEGER NOT NULL,
    asked_at INTEGER NOT NULL,
    agent_name TEXT NOT NULL,
    person_name TEXT NOT NULL,
    chat_name TEXT NOT NULL,
    buttons_json TEXT NOT NULL,
    protected INTEGER NOT NULL CHECK (protected IN (0, 1)),
    due_woken_at INTEGER,
    ending TEXT CHECK (ending IN ('answered', 'withdrawn', 'replaced', 'expired', 'moot')),
    ended_at INTEGER,
    answer_json TEXT,
    client_action_id TEXT,
    PRIMARY KEY (org_id, ask_id),
    UNIQUE (org_id, serial),
    UNIQUE (org_id, agent_id, request_key),
    UNIQUE (org_id, widget_id)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS kin_asks_open_recipient ON kin_asks (org_id, agent_id, recipient, person_id)
    WHERE ending IS NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS kin_asks_open_due ON kin_asks (org_id, due_at) WHERE ending IS NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS kin_asks_open_expires ON kin_asks (org_id, expires_at) WHERE ending IS NULL`;
  const [column] =
    yield* sql`SELECT 1 FROM pragma_table_info('kin_messages') WHERE name = 'ask_ref_json'`;
  if (column === undefined) yield* sql`ALTER TABLE kin_messages ADD COLUMN ask_ref_json TEXT`;
});
