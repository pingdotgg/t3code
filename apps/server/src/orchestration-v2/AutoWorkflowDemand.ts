import { EnvironmentId, NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderWorkflowRounds } from "@t3tools/contracts/providerWorkflow";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { QuotaWorkflow } from "./autoWorkflowProtection.ts";
import { releasesWorkflowParticipant } from "./workflowRefusal.ts";

export interface WorkflowAssignmentRetry {
  readonly taskId: NodeId;
  readonly expectedDriver: ProviderDriverKind;
}
const assignmentProfile = Schema.Struct({
  modelSelection: Schema.NullOr(ModelSelection),
  workflowRole: Schema.NullOr(DelegatedTaskRole),
  remoteChild: Schema.NullOr(Schema.Struct({ environmentId: EnvironmentId })),
});
const decodeAssignment = Schema.decodeEffect(Schema.fromJsonString(assignmentProfile));
const decodeRounds = Schema.decodeEffect(Schema.fromJsonString(ProviderWorkflowRounds));

/** One statement observes the same committed child assignments and completion deliveries after a restart.
 * Its participant terms repeat migration 60's guarded index expressions exactly. */
export const readAcceptedQuotaWorkflows = Effect.fn("AutoWorkflowDemand.readAccepted")(function* (
  projectId?: ProjectId,
  declarationTaskId?: NodeId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    owner: string;
    task_id: string;
    parent_thread_id: string;
    child_thread_id: string | null;
    child_project_id: string | null;
    details: string | null;
    project_id: string;
    rounds: string | null;
    participant: string;
    driver: string;
    status: string;
  }>`
    WITH active AS (
      SELECT DISTINCT s.thread_id, COALESCE(CASE WHEN json_valid(s.payload_json) THEN json_extract(s.payload_json, '$.workflowParticipation.declaredBy') END, s.subagent_id) AS owner
      FROM orchestration_v2_projection_subagents s
      JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
      LEFT JOIN orchestration_v2_projection_runs parent ON parent.run_id = s.run_id
      LEFT JOIN orchestration_v2_projection_runs observer ON observer.run_id = COALESCE(
        json_extract(s.payload_json, '$.completionDelivery.observedByRunId'),
        json_extract(s.payload_json, '$.terminalResultObservation.runId'))
      WHERE CASE WHEN json_valid(s.payload_json) THEN json_type(s.payload_json, '$.workflowParticipation') END = 'object'
        AND (${projectId === undefined ? sql`TRUE` : sql`t.project_id = ${projectId}`}
          OR COALESCE(CASE WHEN json_valid(s.payload_json) THEN json_extract(s.payload_json, '$.workflowParticipation.declaredBy') END, s.subagent_id) = ${declarationTaskId ?? null})
        AND t.archived_at IS NULL AND t.deleted_at IS NULL
        AND (s.status IN ('idle','pending','running','waiting')
          OR parent.status IN ('queued','preparing','starting','running','waiting')
          OR observer.status IN ('queued','preparing','starting','running','waiting')
          OR (s.completion_delivery_state IN ('pending','claimed')
              AND COALESCE(json_extract(parent.payload_json, '$.delegatedCompletion.disposition'), 'open') = 'open'))
    )
    SELECT active.owner, t.project_id, s.subagent_id AS task_id, s.thread_id AS parent_thread_id,
      s.child_thread_id, child.project_id AS child_project_id,
      CASE WHEN active.owner = ${declarationTaskId ?? null} THEN json_object(
        'modelSelection', json_extract(s.payload_json, '$.modelSelection'),
        'workflowRole', json_extract(s.payload_json, '$.workflowRole'),
        'remoteChild', json_extract(s.payload_json, '$.remoteChild')) END AS details,
      CASE WHEN s.subagent_id = active.owner THEN json_extract(s.payload_json, '$.workflowParticipation.rounds') END AS rounds,
      json_extract(s.payload_json, '$.workflowParticipation.participant') AS participant, s.driver, s.status
    FROM active
    JOIN orchestration_v2_projection_subagents root ON root.subagent_id = active.owner AND root.thread_id = active.thread_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id = root.thread_id
    JOIN orchestration_v2_projection_runs owner_run ON owner_run.run_id = root.run_id
    JOIN orchestration_v2_projection_subagents s ON s.thread_id = active.thread_id
      AND COALESCE(CASE WHEN json_valid(s.payload_json) THEN json_extract(s.payload_json, '$.workflowParticipation.declaredBy') END, s.subagent_id) = active.owner
    LEFT JOIN orchestration_v2_projection_threads child ON child.thread_id = s.child_thread_id
    WHERE CASE WHEN json_valid(s.payload_json) THEN json_type(s.payload_json, '$.workflowParticipation') END = 'object'
      AND CASE WHEN json_valid(root.payload_json) THEN json_type(root.payload_json, '$.workflowParticipation.rounds') END = 'array'
      AND owner_run.status NOT IN ('cancelled','rolled_back')
      AND COALESCE(json_extract(owner_run.payload_json, '$.delegatedCompletion.disposition'), 'open') != 'stopped'
    ORDER BY active.owner, s.started_at, s.subagent_id
  `.pipe(NodeSqliteClient.readOnly);
  type Member = {
    taskId: NodeId;
    childThreadId: ThreadId | null;
    childProjectId: ProjectId | null;
    driver: ProviderDriverKind;
    status: string;
    selection?: ModelSelection | undefined;
    role?: DelegatedTaskRole | undefined;
    environmentId?: EnvironmentId | undefined;
  };
  const plans: (Omit<QuotaWorkflow, "members"> & {
    parentThreadId: ThreadId;
    members: ReadonlyMap<string, Member>;
  })[] = [];
  for (const [owner, members] of Map.groupBy(rows, (row) => row.owner)) {
    const declaration = members.find((row) => row.rounds !== null);
    if (!declaration?.rounds) continue;
    const assignments = new Map<string, ProviderDriverKind>();
    const accepted = new Map<string, Member>();
    const ended = new Set<string>();
    for (const member of members) {
      if (releasesWorkflowParticipant(member.status)) {
        ended.add(member.participant);
      } else {
        const driver = ProviderDriverKind.make(member.driver);
        assignments.set(member.participant, driver);
        if (member.details) {
          const details = yield* decodeAssignment(member.details);
          accepted.set(member.participant, {
            taskId: NodeId.make(member.task_id),
            driver,
            status: member.status,
            childThreadId: member.child_thread_id ? ThreadId.make(member.child_thread_id) : null,
            childProjectId: member.child_project_id
              ? ProjectId.make(member.child_project_id)
              : null,
            role: details.workflowRole ?? undefined,
            selection: details.modelSelection ?? undefined,
            environmentId: details.remoteChild?.environmentId,
          });
        }
      }
    }
    plans.push({
      declarationTaskId: NodeId.make(owner),
      parentThreadId: ThreadId.make(declaration.parent_thread_id),
      members: accepted,
      projectId: ProjectId.make(declaration.project_id),
      rounds: yield* decodeRounds(declaration.rounds),
      assignments,
      ...(ended.size > 0 ? { ended } : {}),
    });
  }
  return plans;
});
