import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  admissionTriggers,
  captureTurnItems,
  commandFailureSql,
  scheduleAttemptSql,
  turnAttemptSql,
} from "../../failures/ledger.ts";
import { freezeTurnIdentities } from "../../failures/turnIdentity.ts";
import * as ResumableMigration from "../ResumableMigration.ts";

const command = commandFailureSql("c");
export default ResumableMigration.make({
  cursor: Schema.Struct({ after: Schema.Int, head: Schema.Int }),
  start: { after: 0, head: -1 },
  step: Effect.fn("FailureLedger.restoreOverflow")(function* ({ after, head }) {
    const sql = yield* SqlClient.SqlClient;
    if (head < 0) {
      for (const trigger of admissionTriggers) {
        yield* sql.unsafe("DROP TRIGGER IF EXISTS " + trigger.split(" ")[2]);
        yield* sql.unsafe(trigger);
      }
      head = (yield* sql<{
        head: number;
      }>`SELECT coalesce(max(rowid),0) head FROM failure_overflow`)[0]!.head;
    }
    const last = (yield* sql<{ last: number | null }>`SELECT max(rowid) last FROM (
      SELECT rowid FROM failure_overflow WHERE rowid>${after} AND rowid<=${head} ORDER BY rowid LIMIT 256)`)[0]
      ?.last;
    if (!last) return { next: undefined, progress: 1 };

    const high = () =>
      sql<{ seq: number }>`SELECT coalesce(max(seq),0) seq FROM failure_events`.pipe(
        Effect.map((rows) => rows[0]!.seq),
      );
    const before = yield* high();
    // Only the exact retained attempt can restore a marker. Keep old command cards
    // under their turn id here so the ownership migration can reconcile both copies.
    yield* sql.unsafe(
      captureTurnItems(
        "orchestration_v2_projection_turn_items",
        `i.turn_item_id IN (SELECT CASE WHEN attempt_id GLOB 'turn:*' THEN substr(attempt_id,6)
          WHEN attempt_id GLOB 'turn-retry:*' AND json_valid(substr(attempt_id,12))
            THEN json_extract(substr(attempt_id,12),'$[0]') END
        FROM failure_overflow WHERE rowid>? AND rowid<=?)
      AND EXISTS(SELECT 1 FROM failure_overflow o WHERE o.attempt_id=${turnAttemptSql}
        AND o.rowid>? AND o.rowid<=? AND i.updated_at<=o.ingested_at)`,
        "legacy",
      ),
      [after, last, after, last],
    );
    yield* freezeTurnIdentities(sql, { after: before, through: yield* high() });
    yield* sql.unsafe(
      `INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at,evidence)
      SELECT o.attempt_id,'codeship',${command.stage},${command.kind},${command.code},coalesce(c.ended_at,o.ingested_at),
        json_object('threadId',c.thread_id,'taskId',c.task_id)
      FROM failure_overflow o JOIN command_runs c ON c.task_id=substr(o.attempt_id,9)
      WHERE o.rowid>? AND o.rowid<=? AND o.attempt_id GLOB 'command:*'
        AND (c.status IN ('timed_out','lost','unstarted') OR (c.status='exited' AND c.exit_code IS NOT 0))
      UNION ALL
      SELECT o.attempt_id,'codeship','scheduled_final','required_operation_failed','scheduled_run_failed',
        coalesce(s.completed_at,o.ingested_at),json_object('threadId',s.thread_id,'runId',s.run_id)
      FROM failure_overflow o JOIN scheduled_task_runs s ON s.run_id=substr(o.attempt_id,10,length(o.attempt_id)-34)
      WHERE o.rowid>? AND o.rowid<=? AND o.attempt_id=${scheduleAttemptSql("s")} AND s.outcome='failed'`,
      [after, last, after, last],
    );

    // A missing projection is a delivery gap. Make it visible to both the reader
    // and its activation check without fabricating a cause from the attempt id.
    const lost =
      yield* sql`INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at)
      SELECT attempt_id,'codeship','overflow','pipeline','overflow_missing_evidence',ingested_at
      FROM failure_overflow o WHERE rowid>${after} AND rowid<=${last}
        AND NOT EXISTS(SELECT 1 FROM failure_events e WHERE e.attempt_id=o.attempt_id)
      RETURNING seq`;
    if (lost.length)
      yield* sql`INSERT INTO failure_deadletter VALUES(
      lower(hex(randomblob(16))),'overflow_missing_evidence',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`;
    return { next: last === head ? undefined : { after: last, head }, progress: last / head };
  }),
});
