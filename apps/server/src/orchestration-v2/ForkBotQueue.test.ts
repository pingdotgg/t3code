import { assert, it } from "@effect/vitest";
import type { ForkBotItem } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { makeForkBotQueue } from "./ForkBotQueue.ts";

const item = (id: string, kind: ForkBotItem["kind"]): ForkBotItem => ({
  id,
  kind,
  summary: `${id} summary`,
});

it.layer(SqlitePersistence.layerMemory)("ForkBotQueue", (it) => {
  it.effect("lists each bot's items from its live thread, skipping archived threads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const insert = (input: {
        readonly id: string;
        readonly botId: string | null;
        readonly items: ReadonlyArray<ForkBotItem>;
        readonly settled?: boolean;
        readonly archived?: boolean;
        readonly reportedAt?: string;
      }) => {
        const payload = JSON.stringify({
          botId: input.botId,
          settledOverride: input.settled ? "settled" : null,
          botReport: {
            asks: 0,
            status: "",
            due: false,
            items: input.items,
            reportedAt: input.reportedAt ?? "2026-12-03T10:00:00.000Z",
          },
        });
        return sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${input.id}, 'project-1', ${input.id}, 'codex', 'full-access', 'default',
            '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
            ${input.archived ? "2026-12-02T00:00:00.000Z" : null}, NULL, ${payload}
          )
        `;
      };
      yield* insert({ id: "cfo", botId: "cfo", items: [item("CFO-1", "decide")] });
      // A newer report on a settled helper never stands in for the bot's live thread.
      yield* insert({
        id: "cfo-helper",
        botId: "cfo",
        items: [item("OLD-1", "do")],
        settled: true,
        reportedAt: "2026-12-03T11:00:00.000Z",
      });
      yield* insert({ id: "inbox", botId: "inbox", items: [] });
      yield* insert({ id: "gone", botId: "gone", items: [item("GONE-1", "do")], archived: true });
      yield* insert({ id: "plain", botId: null, items: [item("PLAIN-1", "do")] });

      const read = yield* makeForkBotQueue;
      const { entries } = yield* read;
      assert.deepStrictEqual(
        entries.map((entry) => [entry.threadId, entry.botId, entry.item.id]),
        [["cfo", "cfo", "CFO-1"]],
      );
    }),
  );
});
