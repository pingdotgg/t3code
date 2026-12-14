import { expect, it } from "@effect/vitest";
import { NodeId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import { readAcceptedQuotaWorkflows } from "./AutoWorkflowDemand.ts";

it.effect("recovers outstanding seats across upgrade, failed tries and result delivery", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toCodeShipMigrationInclusive: 56 });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','project','example','custom','full-access','default','today','today','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
      VALUES ('parent','thread',1,'custom','completed','today','{}'),('observer','thread',2,'custom','running','today','{}')`;
    const rounds = [
      { id: "first", participants: [{ id: "author" }] },
      { id: "second", participants: [{ id: "critic" }] },
    ];
    const member = (
      id: string,
      participant: string,
      status: string,
      delivery: string,
      declaration: boolean,
    ) =>
      sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
        VALUES (${id},'thread','parent','node','custom','custom','app_owned',${status},'today',${delivery},
          ${JSON.stringify({ workflowParticipation: { participant, ...(declaration ? { rounds } : { declaredBy: "owner" }) } })})`;
    yield* member("owner", "author", "waiting", "pending", true);
    yield* runMigrations();
    const indexed = yield* sql<{
      detail: string;
    }>`EXPLAIN QUERY PLAN SELECT subagent_id FROM orchestration_v2_projection_subagents
      WHERE thread_id = 'thread'
        AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.workflowParticipation') END = 'object'
        AND COALESCE(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workflowParticipation.declaredBy') END, subagent_id) = 'owner'`;
    expect(indexed.some((r) => r.detail.includes("orchestration_v2_workflow_participants"))).toBe(
      true,
    );
    const initial = yield* readAcceptedQuotaWorkflows();
    expect(initial).toHaveLength(1);
    expect([...initial[0]!.assignments.keys()]).toEqual(["author"]);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status='completed', completion_delivery_state='claimed' WHERE subagent_id='owner'`;
    yield* member("attempt", "critic", "failed", "pending", false);
    expect([...(yield* readAcceptedQuotaWorkflows())[0]!.assignments.keys()]).toEqual(["author"]);
    yield* member("retry", "critic", "running", "pending", false);
    expect([...(yield* readAcceptedQuotaWorkflows())[0]!.assignments.keys()].sort()).toEqual([
      "author",
      "critic",
    ]);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status='completed', completion_delivery_state='delivered'`;
    expect(yield* readAcceptedQuotaWorkflows()).toEqual([]);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completion_delivery_state='acknowledged',
      payload_json=json_set(payload_json,'$.completionDelivery.observedByRunId','observer') WHERE subagent_id='retry'`;
    expect(yield* readAcceptedQuotaWorkflows()).toHaveLength(1);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status='cancelled' WHERE run_id='parent'`;
    expect(yield* readAcceptedQuotaWorkflows()).toEqual([]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("reads the accepted routes of every workflow, not only the claimed one", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','project','example','custom','full-access','default','today','today','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
      VALUES ('parent','thread',1,'custom','running','today','{}')`;
    const selection = { instanceId: "alpha-account", model: "large" };
    yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES ('other-owner','thread','parent','node','custom','alpha','app_owned','running','today','pending',
        ${JSON.stringify({
          modelSelection: selection,
          workflowParticipation: {
            participant: "critic",
            rounds: [{ id: "check", participants: [{ id: "critic" }] }],
          },
        })})`;

    const plans = yield* readAcceptedQuotaWorkflows(
      ProjectId.make("project"),
      NodeId.make("claiming-owner"),
    );

    expect(plans[0]?.members.get("critic")?.selection).toEqual(selection);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
