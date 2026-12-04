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

        // Simulate failure inside transaction after dropping triggers: old trigger must be rolled back intact.
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`
          CREATE TRIGGER orchestration_v2_message_search_insert
          AFTER INSERT ON orchestration_v2_projection_messages
          WHEN new.streaming = 0
          BEGIN
            INSERT INTO orchestration_v2_message_search (rowid, text) VALUES (new.rowid, '');
          END
        `;
        const failingSql = new Proxy(sql, {
          apply(target, thisArg, argArray) {
            const rawText = Array.isArray(argArray[0])
              ? (argArray[0] as ReadonlyArray<string>).join("?")
              : "";
            if (rawText.includes("DELETE FROM orchestration_v2_message_search")) {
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

        const afterRollback = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_schema
          WHERE type = 'trigger'
            AND name IN (
              'orchestration_v2_message_search_insert',
              'orchestration_v2_message_search_update',
              'orchestration_v2_message_search_delete'
            )
        `;
        assert.equal(afterRollback.length, 3);

        // Subsequent recovery run succeeds and upgrades triggers cleanly.
        yield* syncChatMessageSearchTriggers(sql);
        const [recovered] = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_schema
          WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
        `;
        assert.include(recovered?.sql ?? "", CHAT_THREAD_TAG);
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
});
