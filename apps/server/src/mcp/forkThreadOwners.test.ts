import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ForkThreadOwners from "./forkThreadOwners.ts";

it.layer(Layer.provideMerge(ForkThreadOwners.layer, SqlitePersistence.layerMemory))(
  "ForkThreadOwners",
  (it) => {
    it.effect("finds a bot's threads, archived too, and which open threads are claimed", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const insert = (id: string, payload: object, archived = false) =>
          sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, archived_at, deleted_at, payload_json
            ) VALUES (
              ${id}, 'project-1', ${id}, 'codex', 'full-access', 'default',
              '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
              ${archived ? "2026-12-02T00:00:00.000Z" : null}, NULL, ${JSON.stringify(payload)}
            )
          `;
        yield* insert("bot:cfo", { botId: "cfo" });
        yield* insert("project-open", { ownerBotThreadId: "bot:cfo" });
        yield* insert("project-done", { ownerBotThreadId: "bot:cfo" }, true);
        yield* insert("someone-elses", { ownerBotThreadId: "bot:inbox" });
        yield* insert("unowned", {});

        const owners = yield* ForkThreadOwners.ForkThreadOwners;
        const owned = yield* owners.owned(ThreadId.make("bot:cfo"));
        assert.deepStrictEqual(
          owned.map((row) => [row.threadId, Boolean(row.archived)]).toSorted(),
          [
            ["project-done", true],
            ["project-open", false],
          ],
        );
        const claimed = yield* owners.claimed;
        assert.deepStrictEqual(claimed.map((row) => row.threadId).toSorted(), [
          "bot:cfo",
          "project-open",
          "someone-elses",
        ]);
      }),
    );
  },
);
