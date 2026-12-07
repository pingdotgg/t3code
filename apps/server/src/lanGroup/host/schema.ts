import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Like the board, LAN groups live outside the numbered migrations so this fork never claims an
// upstream migration id. The host keeps groups it hosts; `lan_group_links` keeps groups joined.
export const ensureLanGroupHostSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_groups (
      group_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_member_id TEXT NOT NULL,
      group_ai_project_id TEXT,
      group_ai_project_label TEXT,
      direct_commanders_json TEXT NOT NULL DEFAULT '[]',
      last_seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
  `;
  // Added after the first release: the group AI's model, trusted dispatchers and approvers.
  const groupColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(lan_group_groups)`;
  if (!groupColumns.some((column) => column.name === "group_ai_settings_json")) {
    yield* sql`
      ALTER TABLE lan_group_groups ADD COLUMN group_ai_settings_json TEXT NOT NULL DEFAULT '{}'
    `;
  }
  // A removed member keeps its row; the bumped credential version refuses its old credential.
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_members (
      group_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      client TEXT NOT NULL,
      credential_version INTEGER NOT NULL DEFAULT 1,
      ai_offered INTEGER NOT NULL DEFAULT 0,
      ai_status TEXT NOT NULL DEFAULT 'idle',
      read_seq INTEGER NOT NULL DEFAULT 0,
      joined_at TEXT NOT NULL,
      removed_at TEXT,
      PRIMARY KEY (group_id, member_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_messages (
      group_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      author_json TEXT NOT NULL,
      author_member_id TEXT,
      text TEXT NOT NULL,
      mentions_json TEXT NOT NULL,
      reply_to TEXT,
      card_json TEXT,
      card_key TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (group_id, message_id)
    )
  `;
  // Added in round 2: the files a message carries and where its @s sit.
  const messageColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(lan_group_messages)
  `;
  if (!messageColumns.some((column) => column.name === "attachments_json")) {
    yield* sql`ALTER TABLE lan_group_messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'`;
  }
  if (!messageColumns.some((column) => column.name === "mention_spans_json")) {
    yield* sql`ALTER TABLE lan_group_messages ADD COLUMN mention_spans_json TEXT NOT NULL DEFAULT '[]'`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_lan_group_messages_seq ON lan_group_messages (group_id, seq)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_lan_group_messages_card
    ON lan_group_messages (group_id, card_key)
  `;
  // `to_member_id` is set for events only one member receives.
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_events (
      group_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      to_member_id TEXT,
      event_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (group_id, seq)
    )
  `;
  // One link per group; renewing replaces the code, so the old link stops working.
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_invites (
      group_id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_attachments (
      group_id TEXT NOT NULL,
      attachment_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      data BLOB NOT NULL,
      uploaded_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (group_id, attachment_id)
    )
  `;
  // Added in round 2: chat files (`message`) stay with their uploader until a message binds them;
  // earlier rows are AI screenshots.
  const attachmentColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(lan_group_attachments)
  `;
  if (!attachmentColumns.some((column) => column.name === "purpose")) {
    yield* sql`ALTER TABLE lan_group_attachments ADD COLUMN purpose TEXT NOT NULL DEFAULT 'screenshot'`;
  }
  if (!attachmentColumns.some((column) => column.name === "message_id")) {
    yield* sql`ALTER TABLE lan_group_attachments ADD COLUMN message_id TEXT`;
  }
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_requests (
      group_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (group_id, member_id, request_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS lan_group_links (
      group_id TEXT PRIMARY KEY,
      host_url TEXT NOT NULL,
      cert_fingerprint TEXT NOT NULL,
      credential TEXT NOT NULL,
      member_id TEXT NOT NULL,
      name TEXT NOT NULL,
      group_name TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
});
