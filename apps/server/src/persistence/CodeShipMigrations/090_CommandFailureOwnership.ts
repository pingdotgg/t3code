import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  commandCaptureTrigger,
  commandFailureSql,
  commandTaskIdSql,
  turnCaptureTriggers,
} from "../../failures/ledger.ts";
import { landingAttemptRef } from "../../failures/requiredOperation.ts";
import * as ResumableMigration from "../ResumableMigration.ts";

const command = commandFailureSql("c");

export default ResumableMigration.make({
  cursor: Schema.Struct({ after: Schema.Int, head: Schema.Int }),
  start: { after: 0, head: -1 },
  step: Effect.fn("FailureLedger.commandOwnership")(function* ({ after, head }) {
    const sql = yield* SqlClient.SqlClient;
    if (head < 0) {
      for (const trigger of [...turnCaptureTriggers, commandCaptureTrigger]) {
        yield* sql.unsafe("DROP TRIGGER IF EXISTS " + trigger.split(" ")[2]);
        yield* sql.unsafe(trigger);
      }
      head = (yield* sql<{
        head: number;
      }>`SELECT coalesce(max(seq),0) head FROM failure_events`)[0]!.head;
    }
    const last = (yield* sql<{ last: number | null }>`SELECT max(seq) last FROM (
      SELECT seq FROM failure_events WHERE seq>${after} AND seq<=${head} ORDER BY seq LIMIT 256)`)[0]
      ?.last;
    if (!last) return { next: undefined, progress: 1 };

    // Match the original projection and its evidence. A task id alone also matches
    // real delegates, and an orphaned card can outlive the runner's command row.
    const rows = yield* sql.unsafe<{
      seq: number;
      attempt: string;
      task: string;
      thread: string;
      day: string;
      stage: string;
      kind: string;
      code: string;
      cli: number;
    }>(
      `SELECT e.seq,e.attempt_id attempt,${commandTaskIdSql} task,i.thread_id thread,
        substr(e.occurred_at,1,10) day,${command.stage} stage,${command.kind} kind,${command.code} code,${command.cli} cli
      FROM failure_events e JOIN orchestration_v2_projection_turn_items i
        ON i.turn_item_id=CASE WHEN json_valid(e.evidence) THEN json_extract(e.evidence,'$.turnItemId') END
      LEFT JOIN command_runs c ON c.task_id=${commandTaskIdSql} AND c.thread_id=i.thread_id AND c.run_id=i.run_id
      WHERE e.seq>? AND e.seq<=? AND e.producer='codeship' AND e.stage='subagent'
        AND e.class='turn_failed' AND e.code IS NULL AND e.retry_of IS NULL
        AND e.attempt_id='turn:'||i.turn_item_id AND i.status='failed'
        AND i.thread_id=json_extract(e.evidence,'$.threadId')
        AND i.run_id IS json_extract(e.evidence,'$.runId')
        AND (${commandTaskIdSql}) IS NOT NULL`,
      [after, last],
    );

    for (const row of rows) {
      const owner = "command:" + row.task;
      const ref = row.cli ? landingAttemptRef(row.task) : null;
      const [existing] = yield* sql`SELECT 1 FROM failure_events
        WHERE (attempt_id=${owner} AND producer='codeship' AND class IN ('required_operation_failed','command_failed')
          AND json_extract(evidence,'$.threadId')=${row.thread} AND json_extract(evidence,'$.taskId')=${row.task})
        OR (attempt_id IN ('landing:'||${ref},'landing-conflict:'||${ref}) AND producer='codeship_gate' AND stage='landing')
        LIMIT 1`;
      // Keep every sequence addressable. When another receipt already owns the
      // failure the extra card is only a metric, never another incident.
      const attempt = existing ? "command-card:" + row.task : owner;
      const stage = existing ? "command_run" : row.stage;
      const kind = existing ? "command_duplicate" : row.kind;
      const code = existing ? "already_recorded" : row.code;
      const changed = yield* sql`UPDATE failure_events SET
          attempt_id=${attempt},stage=${stage},class=${kind},code=${code},
          evidence=json_set(evidence,'$.taskId',${row.task})
        WHERE seq=${row.seq} AND attempt_id=${row.attempt}
          AND NOT EXISTS (SELECT 1 FROM failure_events WHERE attempt_id=${attempt})
        RETURNING seq`;
      if (!changed.length) continue;
      const compact = (yield* sql`UPDATE failure_overflow SET attempt_id=${attempt}
        WHERE attempt_id=${row.attempt} RETURNING attempt_id`).length;
      yield* sql`UPDATE failure_daily SET events=events-1, overflow=overflow-${compact} WHERE day=${row.day}
        AND signature=json_array('codeship','subagent','turn_failed',NULL) AND events>0 AND overflow>=${compact}`;
      yield* sql`DELETE FROM failure_daily WHERE day=${row.day}
        AND signature=json_array('codeship','subagent','turn_failed',NULL) AND events=0`;
      yield* sql`INSERT INTO failure_daily(day,signature,events,overflow)
        VALUES(${row.day},json_array('codeship',${stage},${kind},${code}),1,${compact})
        ON CONFLICT(day,signature) DO UPDATE SET events=events+1,overflow=overflow+excluded.overflow`;
    }
    return { next: last === head ? undefined : { after: last, head }, progress: last / head };
  }),
});
