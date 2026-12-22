import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("178_ThreadLaunchOrigins", (it) => {
  it.effect("backfills the launching thread from a launched thread's first message only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 177 });
      const at = (minute: number) => `2026-12-01T00:0${minute}:00.000Z`;
      const insertThread = (id: string, payload: string) => sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (
          ${id}, 'project', ${id}, 'codex', 'full-access', 'default', ${at(0)}, ${at(0)}, ${payload}
        )
      `;
      const insertMessage = (threadId: string, minute: number, payload: string) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          ${`${threadId}:${minute}`}, ${threadId}, 'user', 0, ${at(minute)}, ${at(minute)}, ${payload}
        )
      `;
      const thread = (overrides: object = {}) =>
        JSON.stringify({
          creationSource: "mcp",
          title: "kept",
          lineage: { parentThreadId: null },
          ...overrides,
        });
      const linkedSender = { environmentId: "laptop", threadId: "far", title: "Far" };
      const sent = (sender: object, creationSource = "mcp") =>
        JSON.stringify({ creationSource, ...sender });
      const local = sent({ senderThreadId: "source" });

      yield* insertThread("local", thread());
      yield* insertMessage("local", 1, local);
      yield* insertMessage("local", 2, sent({ senderThreadId: "later" }));
      yield* insertThread("linked", thread());
      yield* insertMessage("linked", 1, sent({ linkedSender }));
      // A person started it; an agent only wrote to it later.
      yield* insertThread("user", thread({ creationSource: "web" }));
      yield* insertMessage("user", 1, local);
      yield* insertThread("written-to", thread());
      yield* insertMessage("written-to", 1, "{}");
      yield* insertMessage("written-to", 2, local);
      yield* insertThread("fork", thread({ lineage: { parentThreadId: "parent" } }));
      yield* insertMessage("fork", 1, local);
      yield* insertThread("thread:import:moved", thread());
      yield* insertMessage("thread:import:moved", 1, sent({ linkedSender }));
      // Launched with no message: its first one came later, from its own move or another thread.
      yield* insertThread("self", thread());
      yield* insertMessage("self", 1, sent({ senderThreadId: "self" }, "server"));
      yield* insertThread("message:mcp:ns:thread-send:key", thread());
      yield* insertMessage("message:mcp:ns:thread-send:key", 1, local);
      yield* insertThread("damaged", "");
      yield* insertMessage("damaged", 1, local);
      yield* insertThread("damaged-message", thread());
      yield* insertMessage("damaged-message", 1, "{not json");

      yield* runMigrations({ toMigrationInclusive: 178 });

      const rows = yield* sql<{ readonly id: string; readonly payload: string }>`
        SELECT thread_id AS id, payload_json AS payload FROM orchestration_v2_projection_threads
        WHERE payload_json LIKE '%launchedFrom%' ORDER BY thread_id
      `;
      assert.deepEqual(
        rows.map((row) => [row.id, JSON.parse(row.payload)]),
        [
          ["linked", { ...JSON.parse(thread()), launchedFrom: linkedSender }],
          ["local", { ...JSON.parse(thread()), launchedFrom: { threadId: "source" } }],
        ],
      );
    }),
  );
});
