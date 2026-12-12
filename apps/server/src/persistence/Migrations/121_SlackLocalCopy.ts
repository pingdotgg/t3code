import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE slack_people (
      user_id TEXT NOT NULL PRIMARY KEY,
      name TEXT,
      display_name TEXT,
      real_name TEXT,
      avatar_url TEXT,
      is_bot INTEGER NOT NULL,
      deleted INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE slack_conversations (
      channel_id TEXT NOT NULL PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT,
      topic TEXT,
      team_id TEXT,
      dm_user_id TEXT,
      last_read_ts TEXT,
      unread_count INTEGER,
      latest_ts TEXT,
      readable INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID
  `;

  // Slack timestamps ("1700000001.000002") are not zero-padded and their seconds part can be
  // shorter than 12 digits, so text order is not time order. `ts_key` is the same instant
  // padded to a fixed width; every comparison and ordering in SQL uses it, never `ts`.
  yield* sql`
    CREATE TABLE slack_messages (
      channel_id TEXT NOT NULL,
      ts TEXT NOT NULL,
      ts_key TEXT NOT NULL,
      thread_ts TEXT,
      user_id TEXT,
      author_name TEXT,
      text TEXT NOT NULL,
      subtype TEXT,
      files_json TEXT NOT NULL,
      reactions_json TEXT NOT NULL,
      reply_count INTEGER NOT NULL,
      reply_user_ids_json TEXT NOT NULL,
      latest_reply_ts TEXT,
      edited_ts TEXT,
      permalink TEXT,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, ts)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX slack_messages_thread ON slack_messages (channel_id, thread_ts, ts_key)
  `;
  yield* sql`
    CREATE INDEX slack_messages_channel_time ON slack_messages (channel_id, ts_key)
  `;

  // An empty thread_ts is the conversation's top level: it is part of the key, so it cannot
  // be NULL.
  yield* sql`
    CREATE TABLE slack_history_sync (
      channel_id TEXT NOT NULL,
      thread_ts TEXT NOT NULL DEFAULT '',
      synced_at INTEGER NOT NULL,
      oldest_ts TEXT,
      complete INTEGER NOT NULL,
      newest_synced_ts TEXT,
      PRIMARY KEY (channel_id, thread_ts)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE slack_list_entries (
      tab TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      thread_ts TEXT NOT NULL DEFAULT '',
      sort_ts TEXT NOT NULL,
      sort_key TEXT NOT NULL,
      reason TEXT,
      PRIMARY KEY (tab, channel_id, thread_ts)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE slack_list_fetches (
      tab TEXT NOT NULL PRIMARY KEY,
      fetched_at INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE slack_meta (
      key TEXT NOT NULL PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID
  `;
});
