import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pipeline_feishu_config (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      relay_url TEXT,
      relay_token_provider TEXT,
      relay_token_reference TEXT CHECK (relay_token_reference GLOB 'bws://?*'),
      project_id TEXT,
      auto_read_only_reply INTEGER NOT NULL CHECK (auto_read_only_reply IN (0, 1)),
      reply_in_thread INTEGER NOT NULL CHECK (reply_in_thread IN (0, 1)),
      notify_on_needs_you INTEGER NOT NULL CHECK (notify_on_needs_you IN (0, 1)),
      CHECK (
        (relay_url IS NULL AND relay_token_provider IS NULL AND relay_token_reference IS NULL)
        OR (relay_url IS NOT NULL AND relay_token_provider IS NOT NULL AND relay_token_reference IS NOT NULL AND project_id IS NOT NULL)
      )
    ) STRICT
  `;
  yield* sql`
    CREATE TABLE pipeline_feishu_tickets (
      id TEXT PRIMARY KEY NOT NULL,
      message_id TEXT NOT NULL UNIQUE,
      chat_id TEXT NOT NULL,
      chat_type TEXT NOT NULL CHECK (chat_type IN ('group', 'p2p')),
      sender_name TEXT,
      sender_id TEXT NOT NULL,
      text TEXT NOT NULL,
      attachments_json TEXT NOT NULL CHECK (json_valid(attachments_json)),
      status TEXT NOT NULL CHECK (status IN ('pending', 'answered', 'converted')),
      reply_text TEXT,
      project_id TEXT,
      spawned_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT
  `;
  yield* sql`CREATE INDEX pipeline_feishu_tickets_updated ON pipeline_feishu_tickets(updated_at DESC, id)`;
});
