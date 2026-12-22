import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("178_ThreadLaunchOrigins", (it) => {
  it.effect("backfills the launching thread from the message a thread was launched with only", () =>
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
      const insertMessage = (threadId: string, messageId: string, payload: string) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (${messageId}, ${threadId}, 'user', 0, ${at(1)}, ${at(1)}, ${payload})
      `;
      const thread = (overrides: object = {}) =>
        JSON.stringify({
          creationSource: "mcp",
          title: "kept",
          lineage: { parentThreadId: null },
          ...overrides,
        });
      const linkedSender = { environmentId: "laptop", threadId: "far", title: "Far" };
      const sent = (sender: object) => JSON.stringify({ creationSource: "mcp", ...sender });
      const local = sent({ senderThreadId: "source" });
      const insertLaunched = (id: string, message: string, payload = thread()) =>
        Effect.andThen(insertThread(id, payload), insertMessage(id, id, message));

      yield* insertLaunched("mcp:local", local);
      yield* insertMessage("mcp:local", "mcp:later", sent({ senderThreadId: "later" }));
      yield* insertLaunched("mcp:linked", sent({ linkedSender }));
      yield* insertThread("thread:mcp:ns:key:0", thread());
      yield* insertMessage("thread:mcp:ns:key:0", "message:mcp:ns:key:0", local);
      // Launched with no message, then written to by another thread.
      yield* insertThread("mcp:silent", thread());
      yield* insertMessage("mcp:silent", "message:mcp:attachments:digest", local);
      yield* insertLaunched("mcp:user", local, thread({ creationSource: "web" }));
      yield* insertLaunched("mcp:fork", local, thread({ lineage: { parentThreadId: "parent" } }));
      yield* insertLaunched("mcp:damaged", local, "");
      yield* insertLaunched("mcp:damaged-message", "{not json");
      yield* insertLaunched("mcp:empty-link", sent({ linkedSender: {} }));
      yield* insertLaunched(
        "mcp:number-title",
        sent({ linkedSender: { ...linkedSender, title: 1 } }),
      );
      yield* insertLaunched(
        "mcp:list-id",
        sent({ linkedSender: { ...linkedSender, threadId: [] } }),
      );
      yield* insertLaunched("mcp:blank-sender", sent({ senderThreadId: "\f\u00a0" }));

      yield* runMigrations({ toMigrationInclusive: 178 });

      const rows = yield* sql<{ readonly id: string; readonly payload: string }>`
        SELECT thread_id AS id, payload_json AS payload FROM orchestration_v2_projection_threads
        WHERE payload_json LIKE '%launchedFrom%' ORDER BY thread_id
      `;
      assert.deepEqual(
        rows.map((row) => [row.id, JSON.parse(row.payload)]),
        [
          ["mcp:linked", { ...JSON.parse(thread()), launchedFrom: linkedSender }],
          ["mcp:local", { ...JSON.parse(thread()), launchedFrom: { threadId: "source" } }],
          [
            "thread:mcp:ns:key:0",
            { ...JSON.parse(thread()), launchedFrom: { threadId: "source" } },
          ],
        ],
      );
    }),
  );
});
