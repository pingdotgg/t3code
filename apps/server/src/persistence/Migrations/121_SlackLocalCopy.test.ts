import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const SLACK_TABLES = {
  slack_people: [
    "user_id",
    "name",
    "display_name",
    "real_name",
    "avatar_url",
    "is_bot",
    "deleted",
    "updated_at",
  ],
  slack_conversations: [
    "channel_id",
    "kind",
    "name",
    "topic",
    "team_id",
    "dm_user_id",
    "last_read_ts",
    "unread_count",
    "latest_ts",
    "readable",
    "updated_at",
  ],
  slack_messages: [
    "channel_id",
    "ts",
    "ts_key",
    "thread_ts",
    "user_id",
    "author_name",
    "text",
    "subtype",
    "files_json",
    "reactions_json",
    "reply_count",
    "reply_user_ids_json",
    "latest_reply_ts",
    "edited_ts",
    "permalink",
    "fetched_at",
  ],
  slack_history_sync: [
    "channel_id",
    "thread_ts",
    "synced_at",
    "oldest_ts",
    "complete",
    "newest_synced_ts",
  ],
  slack_list_entries: ["tab", "channel_id", "thread_ts", "sort_ts", "sort_key", "reason"],
  slack_list_fetches: ["tab", "fetched_at"],
  slack_meta: ["key", "value"],
} as const;

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("121_SlackLocalCopy", (it) => {
  it.effect("adds the Slack local-copy tables and leaves existing rows unchanged", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 120 });

      const slackTables = () => sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'slack\\_%' ESCAPE '\\'
        ORDER BY name
      `;
      assert.deepEqual(yield* slackTables(), []);

      yield* sql`
        INSERT INTO issue_tracker_accounts (tracker, account_id, created_at)
        VALUES ('linear', 'acct-1', '2026-11-01T00:00:00.000Z'),
          ('jira', 'acct-2', '2026-11-02T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO workflow_pool_places (pool, size, run_id, name, state)
        VALUES ('builds', 2, 'run-1', 'slot', 'held')
      `;
      const accounts = () => sql`SELECT * FROM issue_tracker_accounts ORDER BY account_id`;
      const places = () => sql`SELECT * FROM workflow_pool_places`;
      const accountsBefore = yield* accounts();
      const placesBefore = yield* places();
      assert.strictEqual(accountsBefore.length, 2);
      assert.strictEqual(placesBefore.length, 1);

      assert.deepEqual(
        (yield* runMigrations({ toMigrationInclusive: 121 })).map(([id, name]) => `${id}_${name}`),
        ["121_SlackLocalCopy"],
      );

      assert.deepEqual(
        (yield* slackTables()).map((row) => row.name),
        Object.keys(SLACK_TABLES).toSorted(),
      );
      for (const [table, columns] of Object.entries(SLACK_TABLES)) {
        const info = yield* sql<{ name: string }>`
          SELECT name FROM pragma_table_info(${table}) ORDER BY cid
        `;
        assert.deepEqual(
          info.map((row) => row.name),
          [...columns],
          table,
        );
      }
      assert.deepEqual(yield* accounts(), accountsBefore);
      assert.deepEqual(yield* places(), placesBefore);
    }),
  );

  it.effect(
    "keys history and list tables on an empty thread_ts for a conversation's top level",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();

        yield* sql`
        INSERT INTO slack_history_sync (channel_id, synced_at, complete) VALUES ('C1', 1, 0)
      `;
        yield* sql`
        INSERT INTO slack_list_entries (tab, channel_id, sort_ts, sort_key)
        VALUES ('dms', 'C1', '1700000001.000001', '001700000001.000001')
      `;
        const rows = yield* sql<{ thread_ts: string }>`
        SELECT thread_ts FROM slack_history_sync
        UNION ALL SELECT thread_ts FROM slack_list_entries
      `;
        assert.deepEqual(rows, [{ thread_ts: "" }, { thread_ts: "" }]);

        const duplicate = yield* Effect.flip(
          sql`
          INSERT INTO slack_list_entries (tab, channel_id, sort_ts, sort_key)
          VALUES ('dms', 'C1', '1700000002.000001', '001700000002.000001')
        `,
        );
        assert.strictEqual(duplicate._tag, "SqlError");
      }),
  );
});
