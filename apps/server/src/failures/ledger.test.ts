// @effect-diagnostics nodeBuiltinImport:off -- Exercises the standalone CLI input and native SQLite connection.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { expect, it } from "@effect/vitest";
import { captureTurnItems, failureSchema, failureRetention } from "./ledger.ts";
import { reportFailure } from "./report.ts";

function install(db: NodeSqlite.DatabaseSync) {
  db.exec(`CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT PRIMARY KEY,thread_id,run_id,updated_at,status,type,payload_json);
    CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY,provider,provider_instance_id,payload_json);
    CREATE TABLE scheduled_task_runs(run_id,thread_id,started_at,outcome,completed_at);
    CREATE TABLE command_runs(task_id,thread_id,status,exit_code,ended_at,required_operation,lost_reason);`);
  for (const statement of failureSchema) db.exec(statement);
}
const table = "orchestration_v2_projection_turn_items";
it("retains insert and update failures after success, suppresses replays and rolls back with the item", () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  install(db);
  const write = db.prepare(
    `INSERT INTO ${table} VALUES(?,'thread','run','2026-12-01',?,?,?) ON CONFLICT(turn_item_id) DO UPDATE SET status=excluded.status,type=excluded.type,payload_json=excluded.payload_json`,
  );
  write.run("a", "failed", "error", '{"failure":{"class":"refusal","message":"secret"}}');
  write.run("a", "completed", "error", "{}");
  write.run("b", "running", "dynamic_tool", "{}");
  write.run("b", "failed", "error", "{}");
  db.exec("BEGIN");
  write.run("c", "failed", "error", "{}");
  db.exec("ROLLBACK");
  write.run("d", "failed", "command_execution", "{}");
  write.run("m", "completed", "dynamic_tool", '{"output":{"isError":true}}');
  db.exec(captureTurnItems(table, "1"));
  expect(db.prepare("SELECT attempt_id,class FROM failure_events ORDER BY seq").all()).toEqual([
    { attempt_id: "turn:a", class: "refusal" },
    { attempt_id: "turn:b", class: "turn_failed" },
    { attempt_id: "turn:d", class: "turn_failed" },
    { attempt_id: "turn:m", class: "contract_violation" },
  ]);
  expect(db.prepare("SELECT sum(events) AS n FROM failure_daily").get()?.n).toBe(4);
  expect(JSON.stringify(db.prepare("SELECT * FROM failure_events").all())).not.toContain("secret");
});
it("links repeated native attempts on one item and deduplicates its recovery", () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  install(db);
  db.exec(`INSERT INTO ${table} VALUES('a','thread','run','2026-12-01','running','error','{"retry":{"attempt":1}}');
    UPDATE ${table} SET payload_json='{"retry":{"attempt":2}}';
    UPDATE ${table} SET status='completed';`);
  const rows = db.prepare("SELECT attempt_id,retry_of FROM failure_events ORDER BY seq").all();
  expect(rows).toHaveLength(2);
  expect(rows[0]?.retry_of).toBeNull();
  expect(rows[1]?.retry_of).toBe(rows[0]?.attempt_id);
});

it("records interrupted landings once and leaves normal exits to the landing CLI", () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  install(db);
  db.exec(`INSERT INTO command_runs(task_id,thread_id,status,required_operation) VALUES
    ('deadline','t','running','landing'),('worker','t','running','landing'),
    ('unstarted','t','running','landing'),('cli','t','running','landing'),
    ('cancel','t','running','landing');
    UPDATE command_runs SET status='timed_out' WHERE task_id='deadline';
    UPDATE command_runs SET status='lost',lost_reason='rebooted' WHERE task_id='worker';
    UPDATE command_runs SET status='lost',lost_reason='no-pid' WHERE task_id='unstarted';
    UPDATE command_runs SET status='exited',exit_code=1 WHERE task_id='cli';
    UPDATE command_runs SET status='stopped' WHERE task_id='cancel';
    UPDATE command_runs SET status=status;`);
  expect(db.prepare("SELECT attempt_id,stage,code FROM failure_events ORDER BY seq").all()).toEqual(
    [
      { attempt_id: "command:deadline", stage: "landing", code: "timed_out" },
      { attempt_id: "command:worker", stage: "landing", code: "lost" },
    ],
  );
});

it("keeps unclassified commands distinct from required gates and expires old daily totals with their raw rows", () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  install(db);
  db.exec(`INSERT INTO command_runs VALUES('task','thread','running',NULL,NULL,'repository_gate',NULL),('red','thread','running',NULL,NULL,NULL,NULL);
    UPDATE command_runs SET status='exited',exit_code=1;
    INSERT INTO scheduled_task_runs VALUES('run','thread','2020','running',NULL);
    UPDATE scheduled_task_runs SET outcome='failed';
  `);
  expect(db.prepare("SELECT attempt_id,class FROM failure_events ORDER BY seq").all()).toEqual([
    { attempt_id: "command:task", class: "required_operation_failed" },
    { attempt_id: "command:red", class: "command_failed" },
    { attempt_id: "schedule:run:2020", class: "required_operation_failed" },
  ]);
  const insert = db.prepare(
    "INSERT INTO failure_events(attempt_id,producer,stage,class,occurred_at,ingested_at) VALUES(?,'p','s','c','2000-01-01','2000-01-01')",
  );
  for (let i = 0; i < 1002; i++) insert.run(String(i));
  insert.run("1001");
  expect(
    db.prepare("SELECT events,overflow FROM failure_daily WHERE day='2000-01-01'").get(),
  ).toEqual({ events: 1002, overflow: 2 });
  for (const sql of failureRetention) db.exec(sql);
  expect(db.prepare("SELECT count(*) n FROM failure_events").get()?.n).toBe(3);
  expect(db.prepare("SELECT 1 FROM failure_daily WHERE day='2000-01-01'").get()).toBeUndefined();
});

it("replays each attempt once across the daily detail cap for its signature", () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  install(db);
  const write = db.prepare(
    `INSERT INTO ${table} VALUES(?,'thread','run',?,'failed','error',json_object('failure',json_object('code',?)))`,
  );
  const day = "2026-12-06";
  for (let i = 1; i <= 1001; i++) write.run(String(i), day, "first");
  write.run("new-code", day, "second");
  write.run("new-day", "2026-12-07", "first");

  const check = () => {
    const details = db
      .prepare(
        "SELECT attempt_id FROM failure_events e WHERE NOT EXISTS (SELECT 1 FROM failure_overflow o WHERE o.attempt_id=e.attempt_id) ORDER BY seq",
      )
      .all();
    expect(details.map((row) => row.attempt_id)).toEqual([
      ...Array.from({ length: 1000 }, (_, index) => `turn:${index + 1}`),
      "turn:new-code",
      "turn:new-day",
    ]);
    expect(db.prepare("SELECT attempt_id FROM failure_overflow").all()).toEqual([
      { attempt_id: "turn:1001" },
    ]);
    expect(
      db.prepare("SELECT sum(events) events, sum(overflow) overflow FROM failure_daily").get(),
    ).toEqual({ events: 1003, overflow: 1 });
  };
  check();
  db.exec(captureTurnItems(table, "1"));
  check();
});

it("quarantines invalid reports by digest and accepts the next valid attempt", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "failure-ledger-"));
  try {
    const path = NodePath.join(dir, "test.db");
    using db = new NodeSqlite.DatabaseSync(path);
    install(db);
    const report = (value: string) =>
      reportFailure(path, NodeStream.Readable.from([Buffer.from(value)]));
    for (let i = 0; i < 3; i++) await expect(report("secret")).rejects.toThrow("Invalid failure");
    await expect(report("x".repeat(10 * 1024 * 1024))).rejects.toThrow("32 KiB");
    const valid = JSON.stringify({
      attemptId: "a",
      stage: "land",
      producer: "gate",
      class: "required_operation_failed",
      occurredAt: "2026-12-01T12:00:00.000Z",
    });
    for (const invalid of [
      { occurredAt: "2026-02-30T10:00:00.000Z" },
      { observedAt: "2026-12-01T25:00:00.000Z" },
      { producer: "p".repeat(129) },
      { stage: "x".repeat(129) },
    ])
      await expect(report(JSON.stringify({ ...JSON.parse(valid), ...invalid }))).rejects.toThrow(
        "Invalid failure",
      );
    await report(valid);
    await report(valid);
    expect(db.prepare("SELECT count(*) n FROM failure_events").get()?.n).toBe(1);
    expect(db.prepare("SELECT count(*) n FROM failure_deadletter").get()?.n).toBe(2);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it("recovers a 50-attempt burst when the writer dies inside a transaction", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "failure-restart-"));
  try {
    const path = NodePath.join(dir, "ledger.sqlite");
    {
      using db = new NodeSqlite.DatabaseSync(path);
      db.exec("PRAGMA journal_mode=WAL");
      install(db);
    }
    const writer = `
      const NodeSqlite=require("node:sqlite");
      const db=new NodeSqlite.DatabaseSync(process.argv[1]);
      const insert=db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES(?,'thread','run','2026-12-01','failed','error','{}') ON CONFLICT DO NOTHING");
      for(let i=0;i<50;i++) {
        db.exec("BEGIN"); insert.run("attempt"+i);
        if(process.argv[2]==="crash" && i===25) process.kill(process.pid,"SIGKILL");
        db.exec("COMMIT");
      }
    `;
    const crashed = NodeChildProcess.spawnSync(process.execPath, ["-e", writer, path, "crash"]);
    expect(crashed.status).not.toBe(0);
    using db = new NodeSqlite.DatabaseSync(path);
    expect(db.prepare("SELECT count(*) n FROM failure_events").get()?.n).toBe(25);
    expect(
      NodeChildProcess.spawnSync(process.execPath, ["-e", writer, path, "restart"]).status,
    ).toBe(0);
    expect(db.prepare("SELECT count(*) n FROM failure_events").get()?.n).toBe(50);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
