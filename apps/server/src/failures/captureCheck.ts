// @effect-diagnostics nodeBuiltinImport:off -- Native read-only ledger, with the write drills confined to a temporary in-memory database.
import * as NodeSqlite from "node:sqlite";
import * as DateTime from "effect/DateTime";
import {
  commandAttemptSql,
  commandFailureSql,
  failedTurnSql,
  failureSchema,
  ledgerStateSchema,
  scheduleAttemptSql,
  turnAttemptSql,
} from "./ledger.ts";
import { writeReport } from "./report.ts";
import { receiptPage } from "./receipts.ts";
import { identifyFailureCause } from "./causeKey.ts";
import { landingAttemptRef, requiredOperation } from "./requiredOperation.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

function exercise(source: NodeSqlite.DatabaseSync, stamp: string) {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT PRIMARY KEY,thread_id,run_id,updated_at,status,type,payload_json);
    CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY,provider,provider_instance_id,payload_json);
    CREATE TABLE scheduled_task_runs(run_id,thread_id,started_at,outcome,completed_at);
    CREATE TABLE command_runs(task_id,thread_id,status,exit_code,ended_at,required_operation,lost_reason);`);
  // Check installed trigger definitions, but only execute SQL from the shipped migrations.
  const installed = source.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?");
  const missing = new Set<string>();
  for (const sql of [...failureSchema, ...ledgerStateSchema]) {
    const name = /^CREATE TRIGGER (\w+)/.exec(sql)?.[1];
    if (name && installed.get(name)?.sql !== sql.trim()) missing.add(name);
    db.exec(sql);
  }
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES('drill','t','run',?,'failed','error',?)",
  ).run(stamp, '{"failure":{"code":"drill_session"}}');
  db.prepare("INSERT INTO command_runs VALUES('drill','t','running',NULL,?,'delivery',NULL)").run(
    stamp,
  );
  db.exec("UPDATE command_runs SET status='exited',exit_code=1");
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES('card','t','run',?,'failed','subagent',?)",
  ).run(stamp, '{"origin":"app_owned","command":{"command":"probe"},"subagentId":"drill"}');
  db.prepare("INSERT INTO scheduled_task_runs VALUES('drill','t',?,'running',?)").run(stamp, stamp);
  db.exec("UPDATE scheduled_task_runs SET outcome='failed'");
  for (const [stage, kind] of [
    ["stall", "stall"],
    ["pre_push", "required_operation_failed"],
  ] as const) {
    writeReport(db, {
      attemptId: "drill:" + stage,
      producer: "drill",
      stage,
      class: kind,
      code: "drill_" + stage,
      occurredAt: stamp,
    });
  }
  const page = receiptPage(db, 0);
  const detected = (component: string, operation: string, code: string, kind: string) => {
    const key = identifyFailureCause({ component, operation, code })?.key.slice(5);
    return (
      !missing.has("failure_event_admission") &&
      !missing.has("failure_event_compact") &&
      page.receipts.filter((r) => r.kind === kind && r.cause === key && r.at === Date.parse(stamp))
        .length === 1
    );
  };
  return {
    session:
      !missing.has("failure_turn_0") &&
      !missing.has("failure_turn_1") &&
      detected("codeship", "error", "drill_session", "runtime"),
    required:
      !missing.has("failure_required_command") &&
      !db.prepare("SELECT 1 FROM failure_events WHERE attempt_id='turn:card'").get() &&
      detected("codeship", "delivery", "exited", "gate"),
    schedule:
      !missing.has("failure_schedule_terminal") &&
      detected("codeship", "scheduled_final", "scheduled_run_failed", "schedule"),
    stall: detected("drill", "stall", "drill_stall", "stall"),
    gate: detected("drill", "pre_push", "drill_pre_push", "gate"),
  };
}

// Select expected failures from the operations themselves, including operations lacking any ledger row.
export function checkCapture(db: NodeSqlite.DatabaseSync, now: number) {
  const from = iso(now - 7 * 86400000),
    until = iso(now - 300000);
  const drills = exercise(db, iso(now));
  const attempts = new Set<string>();
  const recorded = db.prepare(
    "SELECT 1 FROM failure_events WHERE attempt_id=? AND class<>'pipeline'",
  );
  const seen = (id: string) => Boolean(recorded.get(id));
  // Only projection failures were backfilled. Commands and schedules before installation had no receipt contract.
  const installed = db
    .prepare(
      "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',created_at) AS at FROM codeship_migrations WHERE name='FailureLedger'",
    )
    .get()?.at;
  if (typeof installed !== "string") throw new Error("Missing failure ledger installation time.");
  const since = installed > from ? installed : from;
  // Sample commands separately so a burst cannot displace delegate failures. Use the
  // producer's ownership fields independently of the ledger's attempt classification.
  const card = `CASE WHEN i.type='subagent' AND json_valid(i.payload_json) THEN
      json_extract(i.payload_json,'$.origin')='app_owned'
      AND json_type(i.payload_json,'$.command')='object'
      AND json_extract(i.payload_json,'$.childThreadId') IS NULL
      AND json_extract(i.payload_json,'$.remoteChild') IS NULL END`;
  for (const row of db
    .prepare(`SELECT ${turnAttemptSql} AS attempt FROM orchestration_v2_projection_turn_items i
    WHERE i.rowid > (SELECT max(rowid)-4096 FROM orchestration_v2_projection_turn_items)
      AND i.updated_at BETWEEN ? AND ? AND (${failedTurnSql}) AND (${card}) IS NOT TRUE
    ORDER BY i.updated_at DESC LIMIT 100`)
    .all(from, until))
    attempts.add(String(row.attempt));
  for (const row of db
    .prepare(`SELECT ${scheduleAttemptSql("s")} AS attempt FROM scheduled_task_runs s
    WHERE outcome='failed' AND completed_at BETWEEN ? AND ? ORDER BY completed_at DESC LIMIT 100`)
    .all(since, until))
    attempts.add(String(row.attempt));
  // The relay accepts 556 samples. Cards share the 256 command slots, including
  // commands with no runner row, leaving 100 each for turns, schedules and delegates.
  const commands = new Set<string>();
  const command = commandFailureSql("c");
  for (const row of db
    .prepare(`SELECT json_extract(i.payload_json,'$.subagentId') task_id
      FROM orchestration_v2_projection_turn_items i
      LEFT JOIN command_runs c ON c.thread_id=i.thread_id AND c.task_id=CASE WHEN json_valid(i.payload_json)
        THEN json_extract(i.payload_json,'$.subagentId') END
      WHERE i.rowid > (SELECT max(rowid)-4096 FROM orchestration_v2_projection_turn_items)
        AND i.type='subagent' AND i.status='failed' AND i.updated_at BETWEEN ? AND ?
        AND (${card}) AND NOT ${command.cli}
      ORDER BY i.updated_at DESC LIMIT 100`)
    .all(from, until))
    commands.add("command:" + String(row.task_id));

  for (const row of db
    .prepare(`SELECT ${commandAttemptSql("c")} AS attempt,task_id,command,status,required_operation,
      ${command.landingOutcome} AS landing_outcome FROM command_runs c
    WHERE ended_at BETWEEN ? AND ? AND started_at>=?
    AND (status IN ('lost','timed_out','unstarted') OR (status='exited' AND exit_code IS NOT 0)) ORDER BY ended_at DESC LIMIT 256`)
    .all(since, until, installed)) {
    if (commands.size >= 256) break;
    const operation = row.required_operation ?? requiredOperation(String(row.command));
    if (operation === "landing" && row.landing_outcome) {
      if (row.status === "exited") {
        const ref = landingAttemptRef(String(row.task_id));
        commands.add(
          seen("landing-conflict:" + ref) ? "landing-conflict:" + ref : "landing:" + ref,
        );
      }
    } else commands.add(String(row.attempt));
  }
  for (const attempt of commands) attempts.add(attempt);

  // A delegate's node id lives in the payload. Its turn item has a separate id and may already be in the sample.
  const children = db
    .prepare(`SELECT a.subagent_id,(
    SELECT ${turnAttemptSql} FROM orchestration_v2_projection_turn_items i
    WHERE i.thread_id=a.thread_id AND i.type='subagent' AND i.status='failed'
      AND CASE WHEN json_valid(i.payload_json) THEN json_extract(i.payload_json,'$.subagentId') END=a.subagent_id
    ORDER BY i.rowid DESC LIMIT 1
  ) AS attempt FROM (
    SELECT subagent_id,thread_id FROM orchestration_v2_projection_subagents
    WHERE status='failed' AND completed_at BETWEEN ? AND ?
      AND CASE WHEN origin='app_owned' AND child_thread_id IS NULL AND json_valid(payload_json)
        THEN json_type(payload_json,'$.command')='object' AND json_extract(payload_json,'$.remoteChild') IS NULL
      END IS NOT TRUE
    ORDER BY completed_at DESC LIMIT 100
  ) a`)
    .all(from, until);
  let missingItems = 0;
  for (const child of children) {
    if (typeof child.attempt === "string") attempts.add(child.attempt);
    else missingItems++;
  }
  let observed = 0;
  for (const id of attempts) if (seen(id)) observed++;
  return { drills, coverage: { expected: attempts.size + missingItems, observed } };
}

export function captureAudit(path: string, now: number) {
  using db = new NodeSqlite.DatabaseSync(path, { readOnly: true, timeout: 5000 });
  return checkCapture(db, now);
}
