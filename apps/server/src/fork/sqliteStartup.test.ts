import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { CHAT_THREAD_TAG } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { runForkSqliteStartup, syncChatMessageSearchTriggers } from "./sqliteStartup.ts";

const makeLayer = () => {
  const databaseLayer = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    databaseLayer,
    ProjectionStore.layer.pipe(Layer.provide(databaseLayer), Layer.provide(NodeCrypto.layerDigest)),
  );
};

describe("fork/sqliteStartup", () => {
  it.effect("#446/#452/#447: runForkSqliteStartup drops retired fork tables idempotently", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE fork_display_mode_told (id TEXT PRIMARY KEY)`;
      yield* sql`CREATE TABLE fork_thread_dashboard (id TEXT PRIMARY KEY)`;
      yield* sql`CREATE TABLE fork_idle_wakes (wake_id TEXT PRIMARY KEY)`;
      yield* sql`CREATE TABLE fork_idle_wake_inflight (run_id TEXT PRIMARY KEY)`;

      yield* runForkSqliteStartup();

      const remaining = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema
        WHERE type = 'table'
          AND name IN (
            'fork_display_mode_told',
            'fork_thread_dashboard',
            'fork_idle_wakes',
            'fork_idle_wake_inflight'
          )
      `;
      assert.deepEqual(remaining, []);

      // Second invocation with none of the tables present succeeds cleanly.
      yield* runForkSqliteStartup();
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "runForkSqliteStartup cancels runless pending legacy FYI items and drops fork_fyi_turn_items_idx idempotently",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = "2026-12-01T00:00:00.000Z";
        yield* sql`
          CREATE INDEX fork_fyi_turn_items_idx
          ON orchestration_v2_projection_turn_items(thread_id, ordinal)
          WHERE type = 'user_message' AND json_extract(payload_json, '$.fyi') = 1
        `;
        const insertItem = (
          id: string,
          ordinal: number,
          runId: string | null,
          status: string,
          payload: Record<string, unknown>,
        ) => sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id,
            type, status, ordinal, payload_json, updated_at
          ) VALUES (
            ${id}, 'thread-legacy', ${runId}, NULL, NULL,
            'user_message', ${status}, ${ordinal}, ${JSON.stringify(payload)}, ${now}
          )
        `;
        yield* insertItem("item-fyi-pending-runless", 1, null, "pending", {
          id: "item-fyi-pending-runless",
          type: "user_message",
          status: "pending",
          runId: null,
          fyi: true,
        });
        yield* insertItem("item-fyi-pending-bound", 2, "run-1", "pending", {
          id: "item-fyi-pending-bound",
          type: "user_message",
          status: "pending",
          runId: "run-1",
          fyi: true,
        });
        yield* insertItem("item-fyi-completed", 3, "run-1", "completed", {
          id: "item-fyi-completed",
          type: "user_message",
          status: "completed",
          runId: "run-1",
          fyi: true,
        });
        yield* insertItem("item-normal-pending", 4, "run-1", "pending", {
          id: "item-normal-pending",
          type: "user_message",
          status: "pending",
          runId: "run-1",
        });

        for (let i = 0; i < 20; i += 1) {
          yield* insertItem(`item-runless-normal-${i}`, 100 + i, null, "completed", {
            id: `item-runless-normal-${i}`,
            type: "user_message",
            status: "completed",
            runId: null,
          });
        }

        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          UPDATE orchestration_v2_projection_turn_items INDEXED BY fork_fyi_turn_items_idx
          SET status = 'cancelled',
              payload_json = json_set(payload_json, '$.status', 'cancelled')
          WHERE type = 'user_message'
            AND json_extract(payload_json, '$.fyi') = 1
            AND status = 'pending'
            AND run_id IS NULL
        `;
        assert.include(plan.map((row) => row.detail).join(" | "), "fork_fyi_turn_items_idx");

        yield* runForkSqliteStartup();

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'fork_fyi_turn_items_idx'
        `;
        assert.deepEqual(indexes, []);

        const rows = yield* sql<{
          readonly turn_item_id: string;
          readonly status: string;
          readonly payload_status: string;
        }>`
          SELECT turn_item_id, status, json_extract(payload_json, '$.status') AS payload_status
          FROM orchestration_v2_projection_turn_items
          WHERE ordinal < 100
          ORDER BY ordinal ASC
        `;
        assert.deepEqual(rows, [
          {
            turn_item_id: "item-fyi-pending-runless",
            status: "cancelled",
            payload_status: "cancelled",
          },
          {
            turn_item_id: "item-fyi-pending-bound",
            status: "pending",
            payload_status: "pending",
          },
          {
            turn_item_id: "item-fyi-completed",
            status: "completed",
            payload_status: "completed",
          },
          {
            turn_item_id: "item-normal-pending",
            status: "pending",
            payload_status: "pending",
          },
        ]);

        // Second run with index already dropped is an O(1) no-op.
        yield* runForkSqliteStartup();
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#497: syncChatMessageSearchTriggers recovers when any search trigger is missing and rolls back atomically on failure",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        for (const triggerName of [
          "orchestration_v2_message_search_insert",
          "orchestration_v2_message_search_update",
          "orchestration_v2_message_search_delete",
        ] as const) {
          yield* sql.unsafe(`DROP TRIGGER ${triggerName}`);
          yield* syncChatMessageSearchTriggers(sql);

          const triggers = yield* sql<{ readonly name: string; readonly sql: string }>`
            SELECT name, sql FROM sqlite_schema
            WHERE type = 'trigger'
              AND name IN (
                'orchestration_v2_message_search_insert',
                'orchestration_v2_message_search_update',
                'orchestration_v2_message_search_delete'
              )
            ORDER BY name ASC
          `;
          assert.deepEqual(
            triggers.map((t) => t.name),
            [
              "orchestration_v2_message_search_delete",
              "orchestration_v2_message_search_insert",
              "orchestration_v2_message_search_update",
            ],
          );
          const insertTrigger = triggers.find(
            (t) => t.name === "orchestration_v2_message_search_insert",
          );
          const updateTrigger = triggers.find(
            (t) => t.name === "orchestration_v2_message_search_update",
          );
          assert.include(insertTrigger?.sql ?? "", CHAT_THREAD_TAG);
          assert.include(updateTrigger?.sql ?? "", CHAT_THREAD_TAG);
        }

        // Simulate failure inside transaction after dropping triggers: old trigger SQL must be rolled back verbatim.
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`
          CREATE TRIGGER orchestration_v2_message_search_insert
          AFTER INSERT ON orchestration_v2_projection_messages
          WHEN new.streaming = 0
          BEGIN
            INSERT INTO orchestration_v2_message_search (rowid, text) VALUES (new.rowid, '');
          END
        `;
        const [legacyBefore] = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_schema
          WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
        `;
        assert.isDefined(legacyBefore?.sql);
        const failingSql = new Proxy(sql, {
          apply(target, thisArg, argArray) {
            const rawText = Array.isArray(argArray[0])
              ? (argArray[0] as ReadonlyArray<string>).join("?")
              : "";
            if (rawText.includes("delete-all")) {
              return Effect.fail(
                new SqlError.SqlError({
                  reason: new SqlError.UnknownError({
                    cause: "simulated mid-sync crash",
                    operation: "execute",
                    message: "simulated mid-sync crash",
                  }),
                }),
              );
            }
            return Reflect.apply(target, thisArg, argArray);
          },
        });
        const exit = yield* Effect.exit(syncChatMessageSearchTriggers(failingSql));
        assert.isTrue(exit._tag === "Failure");

        const afterRollback = yield* sql<{ readonly name: string; readonly sql: string }>`
          SELECT name, sql FROM sqlite_schema
          WHERE type = 'trigger'
            AND name IN (
              'orchestration_v2_message_search_insert',
              'orchestration_v2_message_search_update',
              'orchestration_v2_message_search_delete'
            )
        `;
        assert.equal(afterRollback.length, 3);
        const restoredInsert = afterRollback.find(
          (row) => row.name === "orchestration_v2_message_search_insert",
        );
        assert.equal(restoredInsert?.sql, legacyBefore?.sql);

        // Subsequent recovery run succeeds and upgrades triggers cleanly.
        yield* syncChatMessageSearchTriggers(sql);
        const [recovered] = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_schema
          WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
        `;
        assert.include(recovered?.sql ?? "", CHAT_THREAD_TAG);

        // Second invocation when triggers already match canonical SQL must be a strict no-op (no rebuild).
        let rebuildAttempts = 0;
        const trackingSql = new Proxy(sql, {
          apply(target, thisArg, argArray) {
            const rawText = Array.isArray(argArray[0])
              ? (argArray[0] as ReadonlyArray<string>).join("?")
              : "";
            if (rawText.includes("DROP TRIGGER") || rawText.includes("delete-all")) {
              rebuildAttempts += 1;
            }
            return Reflect.apply(target, thisArg, argArray);
          },
        });
        yield* syncChatMessageSearchTriggers(trackingSql);
        assert.equal(rebuildAttempts, 0);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("#497: syncChatMessageSearchTriggers is a no-op when FTS table does not exist", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_insert`;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_update`;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_delete`;
      yield* sql`DROP TABLE IF EXISTS orchestration_v2_message_search`;

      yield* syncChatMessageSearchTriggers(sql);

      const triggers = yield* sql`
          SELECT name FROM sqlite_schema
          WHERE type = 'trigger' AND name LIKE 'orchestration_v2_message_search_%'
        `;
      assert.deepEqual(triggers, []);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#567: syncChatMessageSearchTriggers rebuilds FTS5 on trigger drift, purging hidden rows and refilling missing visible rows",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = "2026-12-04T00:00:00.000Z";
        const chatThreadId = "thread:fts-rebuild-chat";
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${chatThreadId}, 'project:fts-rebuild', 'Chat Rebuild', 'codex', 'full-access', 'default',
            NULL, ${now}, ${now}, NULL, NULL, ${JSON.stringify({ tags: [CHAT_THREAD_TAG] })}
          )
        `;
        // Simulate drifted legacy trigger (LIKE instead of GLOB) that missed a visible row and indexed a hidden row.
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`
          CREATE TRIGGER orchestration_v2_message_search_insert
          AFTER INSERT ON orchestration_v2_projection_messages
          WHEN new.streaming = 0
          BEGIN
            INSERT INTO orchestration_v2_message_search (rowid, text)
            SELECT new.rowid, json_extract(new.payload_json, '$.text')
            WHERE new.message_id = 'msg:hidden-raw';
          END
        `;
        const insertMsg = (
          id: string,
          role: "user" | "assistant",
          text: string,
          extra: Record<string, unknown> = {},
        ) => sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            ${id}, ${chatThreadId}, NULL, NULL, ${role}, 0, ${now}, ${now},
            ${JSON.stringify({
              id,
              threadId: chatThreadId,
              runId: null,
              nodeId: null,
              role,
              text,
              attachments: [],
              streaming: false,
              createdBy: role === "user" ? "user" : "agent",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
              ...extra,
            })}
          )
        `;
        yield* insertMsg("msg:hidden-raw", "assistant", "HIDDEN_RAW_LEAK_TOKEN");
        yield* insertMsg("chat-reply:visible-1", "assistant", "VISIBLE_REFILL_TOKEN");

        // Before sync, FTS5 contains the leaked hidden row and is missing the visible reply.
        const beforeHidden = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH '"HIDDEN_RAW_LEAK_TOKEN"'
        `;
        const beforeVisible = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH '"VISIBLE_REFILL_TOKEN"'
        `;
        assert.equal(beforeHidden.length, 1);
        assert.equal(beforeVisible.length, 0);

        yield* syncChatMessageSearchTriggers(sql);

        const afterHidden = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH '"HIDDEN_RAW_LEAK_TOKEN"'
        `;
        const afterVisible = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH '"VISIBLE_REFILL_TOKEN"'
        `;
        assert.equal(afterHidden.length, 0);
        assert.equal(afterVisible.length, 1);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "detects trigger drift inside quoted SQL string literals and indexes attachment-only /compact updates",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = "2026-12-04T00:00:00.000Z";
        const chatThreadId = "thread:fts-quoted-drift";
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${chatThreadId}, 'project:fts-drift', 'Chat Drift', 'codex', 'full-access', 'default',
            NULL, ${now}, ${now}, NULL, NULL, ${JSON.stringify({ tags: [CHAT_THREAD_TAG] })}
          )
        `;

        // Mutate whitespace inside a single-quoted string literal in the live insert trigger.
        const [live] = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_schema
          WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
        `;
        assert.isDefined(live);
        const driftedSql = live!.sql.replace("'t3:chat'", "'t3:  chat'");
        assert.notEqual(driftedSql, live!.sql);
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql.unsafe(driftedSql);

        yield* syncChatMessageSearchTriggers(sql);
        const [repaired] = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_schema
          WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
        `;
        assert.include(repaired!.sql, "'t3:chat'");
        assert.notInclude(repaired!.sql, "'t3:  chat'");

        // Attachment-only update on an idle-compaction /compact user message transitions it to visible.
        const compactId = "idle-compact-while-idle:1";
        const basePayload = {
          id: compactId,
          threadId: chatThreadId,
          runId: null,
          nodeId: null,
          role: "user",
          text: "/compact",
          attachments: [] as Array<unknown>,
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
        };
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            ${compactId}, ${chatThreadId}, NULL, NULL, 'user', 0, ${now}, ${now},
            ${JSON.stringify(basePayload)}
          )
        `;
        const hitsBefore = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH '"compact"'
        `;
        assert.equal(hitsBefore.length, 0);

        yield* sql`
          UPDATE orchestration_v2_projection_messages
          SET payload_json = ${JSON.stringify({
            ...basePayload,
            attachments: [
              { type: "image", id: "att-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
            ],
          })}
          WHERE message_id = ${compactId}
        `;
        const hitsAfter = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH '"compact"'
        `;
        assert.equal(hitsAfter.length, 1);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "runForkSqliteStartup creates sealed-worker ledger and partial indexes idempotently",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runForkSqliteStartup();

        const [table] = yield* sql<{ readonly sql: string }>`
        SELECT sql FROM sqlite_schema
        WHERE type = 'table' AND name = 'fork_pruned_worker_threads'
      `;
        assert.isDefined(table);
        assert.include(table!.sql.toUpperCase(), "WITHOUT ROWID");

        const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema
        WHERE type = 'index'
          AND name IN (
            'fork_threads_parent_idx',
            'fork_threads_fork_source_idx',
            'idx_fork_scheduled_tasks_thread',
            'idx_fork_scheduled_tasks_pending_outcome'
          )
        ORDER BY name ASC
      `;
        assert.deepEqual(
          indexes.map((row) => row.name),
          [
            "fork_threads_fork_source_idx",
            "fork_threads_parent_idx",
            "idx_fork_scheduled_tasks_pending_outcome",
            "idx_fork_scheduled_tasks_thread",
          ],
        );

        // Idempotent second invocation succeeds cleanly.
        yield* runForkSqliteStartup();
      }).pipe(Effect.provide(makeLayer())),
  );
});
