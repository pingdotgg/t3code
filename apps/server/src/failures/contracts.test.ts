import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { recordFixClaim, recordScheduledReceipt } from "./contracts.ts";
import { requiredOperation } from "./requiredOperation.ts";
import { failureSchema } from "./ledger.ts";
import { freezeTurnIdentities } from "./turnIdentity.ts";
import { identifyFailureCause } from "./causeKey.ts";
import failureTurnIdentity from "../persistence/CodeShipMigrations/086_FailureTurnIdentity.ts";

it.effect(
  "freezes opaque uncoded fingerprints in both the live write and the bounded migration",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT PRIMARY KEY,thread_id,run_id,updated_at,status,type,payload_json)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY,provider,provider_instance_id,payload_json)`;
      yield* sql`CREATE TABLE scheduled_task_runs(run_id,thread_id,started_at,outcome,completed_at)`;
      yield* sql`CREATE TABLE command_runs(task_id,thread_id,status,exit_code,ended_at,required_operation,lost_reason)`;
      for (const statement of failureSchema) yield* sql.unsafe(statement);
      const message = "Cannot parse HTTP 429 on private-host";
      const expected = identifyFailureCause({
        component: "codeship",
        operation: "error",
        message,
      })?.key;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      VALUES ('live','t','run','stamp','failed','error',json_object('retry',json_object('attempt',1),'failure',json_object('message',${message})))`;
      yield* freezeTurnIdentities(sql, { item: "live", attempt: 1 });
      expect((yield* sql`SELECT masked_template FROM failure_events`)[0]?.masked_template).toBe(
        expected,
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json=json_set(payload_json,'$.failure.message','different')`;
      yield* freezeTurnIdentities(sql, { item: "live", attempt: 1 });
      yield* sql`WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<256)
      INSERT INTO orchestration_v2_projection_turn_items SELECT 'old'||x,'t','run','stamp','failed','error',json_object('failure',json_object('message',${message})) FROM seq`;
      const first = yield* failureTurnIdentity.step(undefined);
      expect(first.next).toBeDefined();
      const last = yield* failureTurnIdentity.step(first.next);
      expect(last.next).toBeUndefined();
      const rows =
        yield* sql`SELECT masked_template,count(*) n FROM failure_events GROUP BY masked_template`;
      expect(rows).toEqual([{ masked_template: expected, n: 257 }]);
      expect(JSON.stringify(rows)).not.toContain("private-host");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it("requires a terminal repository gate or an explicit marker", () => {
  expect(requiredOperation("vp test run broken.test.ts")).toBeNull();
  expect(requiredOperation("echo 'T3_REQUIRED_OPERATION=delivery'")).toBeNull();
  expect(requiredOperation("T3_REQUIRED_OPERATION=migration node migrate.mjs")).toBe("migration");
  expect(requiredOperation("node .github/scripts/landing-turn.cjs land")).toBe("landing");
  expect(requiredOperation("node .github/scripts/landing-turn.cjs land-rebased --head sha")).toBe(
    "landing",
  );
  expect(requiredOperation('pnpm exec node "path with spaces/landing-turn.cjs" land --local')).toBe(
    "landing",
  );
  expect(requiredOperation("node .github/scripts/landing-turn.cjs push sha")).toBe(
    "repository_gate",
  );
  expect(requiredOperation('vp run check:changed; echo "landing-turn.cjs land"')).toBe(
    "repository_gate",
  );
  expect(requiredOperation('echo "node landing-turn.cjs land"')).toBeNull();
  expect(requiredOperation("cat landing-turn.cjs land")).toBeNull();
  expect(requiredOperation("vp run check:changed")).toBe("repository_gate");
});

it.effect("joins reports and proof to their own occurrence or fix chat", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE failure_events(attempt_id PRIMARY KEY,producer,stage,class,code,occurred_at,evidence)`;
    yield* sql`CREATE TABLE monitoring_fix_chats(thread_id PRIMARY KEY,started_at)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id PRIMARY KEY,payload_json)`;
    yield* sql`CREATE TABLE command_runs(thread_id,ended_at,command,status,exit_code)`;
    yield* sql`CREATE TABLE scheduled_task_runs(run_id PRIMARY KEY,thread_id,outcome,reported_outcome,prompt_message_id)`;
    for (let n = 0; n < 10; n++) {
      const threadId = "chat" + n;
      const runId = "run" + n + ":scheduled";
      yield* sql`INSERT INTO scheduled_task_runs VALUES(${runId},${threadId},'succeeded',${n % 2 === 0 ? null : "completed"},NULL)`;
      yield* recordScheduledReceipt(
        sql,
        "scheduled-task-message:" + runId,
        threadId,
        "2026-12-02",
        { timedOut: false, resultRun: { status: "completed" } },
      );
      yield* sql`INSERT INTO monitoring_fix_chats VALUES(${threadId},'2026-12-01')`;
      if (n % 2 !== 0)
        yield* sql`INSERT INTO command_runs VALUES(${threadId},'2026-12-02','vp test run','exited',0)`;
      yield* recordFixClaim(
        sql,
        { id: "msg" + n, threadId, text: "Fixed the reported defect." },
        "2026-12-02",
      );
    }
    yield* sql`INSERT INTO scheduled_task_runs VALUES('background','task','succeeded',NULL,NULL)`;
    yield* recordScheduledReceipt(sql, "scheduled-task-message:background", "task", "2026-12-02", {
      timedOut: true,
    });
    yield* sql`UPDATE scheduled_task_runs SET reported_outcome='completed' WHERE run_id='background'`;
    yield* recordScheduledReceipt(sql, "scheduled-task-message:background", "task", "2026-12-03", {
      timedOut: false,
      resultRun: { status: "completed" },
    });
    const rows = yield* sql<{
      code: string;
      n: number;
    }>`SELECT code,count(*) n FROM failure_events GROUP BY code ORDER BY code`;
    expect(rows).toEqual([
      { code: "missing_run_receipt", n: 5 },
      { code: "unverified_fix", n: 5 },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
