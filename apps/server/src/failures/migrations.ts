import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ResumableMigration from "../persistence/ResumableMigration.ts";
import { freezeTurnIdentities } from "./turnIdentity.ts";
import { recoverySchema } from "./recovery.ts";
import { captureTurnItems, failureSchema } from "./ledger.ts";

export const createLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE command_runs ADD COLUMN required_operation TEXT`;
  yield* sql`ALTER TABLE scheduled_task_runs ADD COLUMN prompt_message_id TEXT`;
  yield* sql`CREATE INDEX scheduled_run_prompt ON scheduled_task_runs(prompt_message_id) WHERE prompt_message_id IS NOT NULL`;
  for (const statement of [...failureSchema, ...recoverySchema]) yield* sql.unsafe(statement);
});

function backfillTurns(nativeCommandsOnly: boolean) {
  return ResumableMigration.make({
    cursor: Schema.Struct({ after: Schema.Int, head: Schema.Int, since: Schema.String }),
    start: { after: 0, head: -1, since: "" },
    step: Effect.fn("FailureLedger.backfill")(function* (cursor) {
      const sql = yield* SqlClient.SqlClient;
      const window =
        cursor.head >= 0
          ? cursor
          : (yield* sql<{ head: number; since: string }>`
      SELECT coalesce(max(rowid),0) AS head, strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days') AS since
      FROM orchestration_v2_projection_turn_items
    `)[0]!;
      const [page] = yield* sql<{ last: number | null }>`
      SELECT max(rowid) AS last FROM (
        SELECT rowid FROM orchestration_v2_projection_turn_items
        WHERE rowid > ${cursor.after} AND rowid <= ${window.head} ORDER BY rowid LIMIT 256
      )
    `;
      const last = page?.last;
      if (last == null) return { next: undefined, progress: 1 };
      const before = nativeCommandsOnly
        ? (yield* sql<{ seq: number }>`SELECT coalesce(max(seq),0) seq FROM failure_events`)[0]!.seq
        : undefined;
      yield* sql.unsafe(
        captureTurnItems(
          "orchestration_v2_projection_turn_items",
          "i.rowid > ? AND i.rowid <= ? AND i.updated_at >= ?" +
            (nativeCommandsOnly ? " AND i.type='command_execution' AND i.status='failed'" : ""),
        ),
        [cursor.after, last, window.since],
      );
      // The initial backfill is followed by the identity migration. An upgrade
      // capturing native commands later must pin its new records in this transaction.
      if (before !== undefined) {
        const through = (yield* sql<{
          seq: number;
        }>`SELECT coalesce(max(seq),0) seq FROM failure_events`)[0]!.seq;
        if (through > before) yield* freezeTurnIdentities(sql, { after: before, through });
      }
      return {
        next: last === window.head ? undefined : { ...window, after: last },
        progress: last / window.head,
      };
    }),
  });
}

export const backfillLedger = backfillTurns(false);
export const backfillNativeCommands = backfillTurns(true);
