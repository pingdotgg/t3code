import { ThreadId, TurnItemId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const layer = it.layer(
  Layer.merge(database, McpAppModelContext.layer.pipe(Layer.provide(database))),
);

const threadId = ThreadId.make("thread-context");
const forkId = ThreadId.make("thread-context-fork");

const insertAppItem = (itemId: string, runId: string, runStatus: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${runId}, ${threadId}, ${runId.length}, 'codex', ${runStatus}, '2026-01-01', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${itemId}, ${threadId}, ${runId}, 0, 'dynamic_tool', 'completed', '2026-01-01', '{}')
    `;
  });

const set = (thread: ThreadId, itemId: string, text: string) =>
  Effect.gen(function* () {
    const store = yield* McpAppModelContext.McpAppModelContext;
    yield* store.set({
      threadId: thread,
      itemId: TurnItemId.make(itemId),
      server: "todos",
      tool: "list_todos",
      text,
    });
  });

const texts = (thread: ThreadId) =>
  Effect.gen(function* () {
    const store = yield* McpAppModelContext.McpAppModelContext;
    const entries = yield* store.forThread(thread);
    return entries.map((entry) => entry.text);
  });

layer("McpAppModelContext", (it) => {
  it.effect("sends only apps still in the thread's history, including a fork's", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      yield* insertAppItem("item-kept", "run-a", "completed");
      yield* insertAppItem("item-rolled-back", "run-bb", "rolled_back");
      yield* set(threadId, "item-kept", "kept");
      yield* set(threadId, "item-rolled-back", "from a rolled-back run");
      yield* set(threadId, "item-deleted", "from an item that is gone");

      yield* set(forkId, "item-kept", "from the fork");
      yield* set(forkId, "item-rolled-back", "inherited before the rollback");

      assert.deepEqual(yield* texts(threadId), ["kept"]);
      assert.deepEqual(yield* texts(forkId), ["from the fork", "inherited before the rollback"]);

      yield* set(threadId, "item-kept", "");
      assert.deepEqual(yield* texts(threadId), []);
    }),
  );

  it.effect("keeps notes across a scheduled fresh run and drops them after a /clear run", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const clearThreadId = ThreadId.make("thread-context-clear");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-clear-base', ${clearThreadId}, 1, 'codex', 'completed', '2026-01-01', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('item-before-clear', ${clearThreadId}, 'run-clear-base', 0, 'dynamic_tool', 'completed', '2026-01-01', '{}')
      `;
      yield* set(clearThreadId, "item-before-clear", "kept-before-clear");
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES (
          'msg-scheduled-item', ${clearThreadId}, 'run-clear-base', 1, 'user_message', 'completed',
          '2026-01-01', ${JSON.stringify({ messageId: "msg-scheduled", scheduledTaskId: "task-1" })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (
          'run-scheduled-fresh', ${clearThreadId}, 10, 'codex', 'completed', '2026-01-01',
          ${JSON.stringify({ freshContext: true, startedAt: "2026-01-01", userMessageId: "msg-scheduled" })}
        )
      `;
      assert.deepEqual(yield* texts(clearThreadId), ["kept-before-clear"]);

      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES (
          'msg-clear-item', ${clearThreadId}, 'run-clear', 2, 'user_message', 'completed',
          '2026-01-01', ${JSON.stringify({ messageId: "msg-clear" })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (
          'run-clear', ${clearThreadId}, 11, 'codex', 'completed', '2026-01-01',
          ${JSON.stringify({ freshContext: true, startedAt: "2026-01-01", userMessageId: "msg-clear" })}
        )
      `;
      assert.deepEqual(yield* texts(clearThreadId), []);
    }),
  );

  it.effect("drops pre-/clear MCP app notes, but not for a restarted scheduled fresh run", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* McpAppModelContext.McpAppModelContext;
      const clearedThread = ThreadId.make("thread-cleared-context");

      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES
          ('run-cleared-before', ${clearedThread}, 1, 'codex', 'completed', '2026-01-01', '{"startedAt":"2026-01-01"}'),
          ('run-cleared-clear', ${clearedThread}, 2, 'codex', 'completed', '2026-01-02', '{"freshContext":true,"startedAt":"2026-01-02","userMessageId":"msg-clear"}'),
          ('run-cleared-after', ${clearedThread}, 3, 'codex', 'completed', '2026-01-03', '{"startedAt":"2026-01-03"}'),
          ('run-cleared-scheduled-fresh', ${clearedThread}, 4, 'codex', 'completed', '2026-01-04', '{"freshContext":true,"startedAt":"2026-01-04","userMessageId":"msg-restart"}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES
          ('item-cleared-before', ${clearedThread}, 'run-cleared-before', 1, 'dynamic_tool', 'completed', '2026-01-01', '{}'),
          ('item-cleared-after', ${clearedThread}, 'run-cleared-after', 2, 'dynamic_tool', 'completed', '2026-01-03', '{}'),
          ('item-cleared-scheduled-prompt', ${clearedThread}, 'run-cleared-scheduled-fresh', 3, 'user_message', 'completed', '2026-01-04', '{"messageId":"msg-scheduled","scheduledTaskId":"sched-1"}'),
          ('item-cleared-restart-prompt', ${clearedThread}, 'run-cleared-scheduled-fresh', 4, 'user_message', 'completed', '2026-01-04', '{"messageId":"msg-restart"}')
      `;

      yield* store.set({
        threadId: clearedThread,
        itemId: TurnItemId.make("item-cleared-before"),
        server: "todos",
        tool: "list_todos",
        text: "stale pre-clear note",
      });
      yield* store.set({
        threadId: clearedThread,
        itemId: TurnItemId.make("item-cleared-after"),
        server: "todos",
        tool: "list_todos",
        text: "fresh post-clear note",
      });

      const entries = yield* store.forThread(clearedThread);
      assert.deepEqual(
        entries.map((entry) => entry.text),
        ["fresh post-clear note"],
      );

      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET status = 'rolled_back'
        WHERE thread_id = ${clearedThread} AND ordinal >= 2
      `;
      const afterRollback = yield* store.forThread(clearedThread);
      assert.deepEqual(
        afterRollback.map((entry) => entry.text),
        ["stale pre-clear note"],
      );
    }),
  );
});
