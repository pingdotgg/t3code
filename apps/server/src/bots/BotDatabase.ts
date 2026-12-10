import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

export class BotDatabase extends Context.Service<BotDatabase, SqlClient.SqlClient>()(
  "t3/bots/BotDatabase",
) {}

export class BotScheduleResults extends Context.Service<BotScheduleResults, PubSub.PubSub<void>>()(
  "t3/bots/BotDatabase/BotScheduleResults",
) {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        avatar_json TEXT NOT NULL,
        home_project_id TEXT NOT NULL,
        conversation_thread_id TEXT,
        model_selection_json TEXT NOT NULL,
        credential_refs_json TEXT NOT NULL,
        allowed_topics_json TEXT NOT NULL,
        source_json TEXT NOT NULL,
        manual_prompt TEXT,
        status TEXT NOT NULL CHECK (status IN ('disabled', 'enabled', 'deleted')),
        created_by_json TEXT NOT NULL
      )
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_schedules (
        id TEXT PRIMARY KEY NOT NULL,
        bot_id TEXT NOT NULL REFERENCES bots(id),
        cron TEXT NOT NULL,
        prompt TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        next_due_at TEXT,
        last_due_at TEXT,
        last_result_json TEXT
      )
    `;
      const scheduleColumns = yield* sql<{ name: string }>`PRAGMA table_info(bot_schedules)`;
      if (!scheduleColumns.some(({ name }) => name === "next_due_at")) {
        yield* sql`ALTER TABLE bot_schedules ADD COLUMN next_due_at TEXT`;
      }
      yield* sql`
      CREATE TRIGGER IF NOT EXISTS bot_schedules_reset_due
      AFTER UPDATE OF cron, enabled ON bot_schedules
      WHEN OLD.cron <> NEW.cron OR OLD.enabled <> NEW.enabled
      BEGIN
        UPDATE bot_schedules SET next_due_at = NULL WHERE id = NEW.id;
      END
    `;
      yield* sql`
      CREATE TRIGGER IF NOT EXISTS bots_reset_schedule_due
      AFTER UPDATE OF status ON bots
      WHEN OLD.status <> NEW.status
      BEGIN
        UPDATE bot_schedules SET next_due_at = NULL WHERE bot_id = NEW.id;
      END
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_runs (
        id TEXT PRIMARY KEY NOT NULL,
        bot_id TEXT NOT NULL REFERENCES bots(id),
        trigger_json TEXT NOT NULL,
        input TEXT,
        thread_id TEXT UNIQUE,
        template_version_json TEXT,
        started_at TEXT NOT NULL,
        start_received_at TEXT,
        finish_received_at TEXT,
        finish_summary TEXT,
        ended_at TEXT,
        status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'silent_failure', 'errored', 'timed_out')),
        error_reason TEXT,
        output_count INTEGER NOT NULL DEFAULT 0 CHECK (output_count >= 0)
      )
    `;
      yield* sql`
      CREATE UNIQUE INDEX IF NOT EXISTS bot_runs_one_running
        ON bot_runs (bot_id) WHERE status = 'running'
    `;
      const runColumns = yield* sql<{ name: string }>`PRAGMA table_info(bot_runs)`;
      if (!runColumns.some(({ name }) => name === "start_receipt_json")) {
        yield* sql`ALTER TABLE bot_runs ADD COLUMN start_receipt_json TEXT`;
      }
      if (!runColumns.some(({ name }) => name === "finish_deadline_ms")) {
        yield* sql`ALTER TABLE bot_runs ADD COLUMN finish_deadline_ms INTEGER`;
      }
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_runs_by_bot
        ON bot_runs (bot_id, started_at DESC, id)
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_schedules_by_bot ON bot_schedules (bot_id)
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS topic_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        topic TEXT NOT NULL,
        source_key TEXT NOT NULL,
        source_json TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (source_key, topic, dedupe_key)
      )
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS topic_messages_by_topic ON topic_messages (topic, seq)
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS desk_decisions (
        message_id TEXT PRIMARY KEY NOT NULL REFERENCES topic_messages(id),
        kind TEXT NOT NULL CHECK (kind IN ('undone', 'adopted', 'rejected')),
        at TEXT NOT NULL,
        reason TEXT,
        CHECK (
          (kind = 'rejected' AND reason IS NOT NULL AND length(trim(reason)) > 0)
          OR (kind <> 'rejected' AND reason IS NULL)
        )
      )
    `;
      yield* sql`
      CREATE TABLE IF NOT EXISTS bot_thread_links (
        bot_id TEXT NOT NULL REFERENCES bots(id),
        thread_id TEXT NOT NULL,
        relation TEXT NOT NULL CHECK (relation IN ('conversation', 'run', 'launched', 'handed_to')),
        at TEXT NOT NULL,
        PRIMARY KEY (bot_id, thread_id)
      )
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS bot_thread_links_by_thread ON bot_thread_links (thread_id)
    `;
    }),
  );
  return sql;
});

export const layerFromHome = (baseDir: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(baseDir, { recursive: true });
      return Layer.merge(
        Layer.effect(BotDatabase, make).pipe(
          Layer.provide(NodeSqliteClient.layer({ filename: path.join(baseDir, "bots.sqlite") })),
        ),
        Layer.effect(BotScheduleResults, PubSub.sliding<void>(1)),
      );
    }),
  );

export const layer = Layer.unwrap(
  Effect.map(ServerConfig.ServerConfig, ({ baseDir }) => layerFromHome(baseDir)),
);
