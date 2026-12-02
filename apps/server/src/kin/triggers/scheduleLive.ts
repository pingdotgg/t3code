import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import { accessSql } from "../people/KinAccess.ts";

export interface NativeTask {
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly projectId: string;
  readonly threadId: string | null;
  readonly threadMode: string | null;
  readonly scheduleType: string | null;
  readonly timeOfDay: string | null;
  readonly weekdays: string | null;
  readonly nextRunAt: string | null;
}

const nativeTasks = (sql: SqlClient.SqlClient) => sql`
  SELECT task_id, title, prompt, enabled, project_id, thread_id, thread_mode, schedule_json,
    json_extract(schedule_json, '$.type') AS schedule_type,
    json_extract(schedule_json, '$.timeOfDay') AS time_of_day,
    json_extract(schedule_json, '$.weekdays') AS weekdays, next_run_at, last_run_at
  FROM scheduled_tasks`;

/** Raw native metadata for edits and in-flight dispatch, not a liveness check. */
export const readNativeTask = Effect.fn("KinScheduleLive.readNativeTask")(function* (
  sql: SqlClient.SqlClient,
  taskId: string,
) {
  const [task] = yield* sql<NativeTask>`SELECT title, prompt, enabled, project_id AS "projectId",
    thread_id AS "threadId", thread_mode AS "threadMode", schedule_type AS "scheduleType",
    time_of_day AS "timeOfDay", weekdays, next_run_at AS "nextRunAt"
    FROM (${nativeTasks(sql)}) WHERE task_id = ${taskId}`;
  return task;
});

const switchOn = (sql: SqlClient.SqlClient, pending: Fragment, native: Fragment) =>
  sql`COALESCE(${pending}, ${native}) = 1`;

const setterAllowed = (sql: SqlClient.SqlClient, org: Fragment, setter: Fragment) =>
  sql`EXISTS (SELECT 1 FROM kin_people p WHERE p.org_id = ${org} AND p.person_id = ${setter}
    AND p.removed_at IS NULL AND ${sql.literal(accessSql("p"))} IN ('owner', 'co_owner'))`;

/**
 * Composable relation for bulk and single reads. `configured_on` is the switch retirement and
 * removal need to preserve; `live` also accounts for the lead, company and shared setter.
 */
export const scheduleState = (sql: SqlClient.SqlClient) => sql`
  SELECT live_state.*, CASE WHEN live AND native_enabled = 1 THEN native_next_run_at END AS next_run_at
  FROM (
    SELECT configured.*, configured_on AND lead_active AND NOT company_paused
      AND (audience <> 'shared' OR ${setterAllowed(sql, sql`configured.org_id`, sql`configured.said_by`)}) AS live
    FROM (
      SELECT s.*, t.title, t.prompt, t.project_id, t.thread_id, t.thread_mode,
        t.schedule_json, t.schedule_type, t.time_of_day, t.weekdays,
        t.last_run_at, t.enabled AS native_enabled, t.next_run_at AS native_next_run_at,
        t.task_id IS NOT NULL AS has_native_task,
        t.task_id IS NOT NULL AND s.deleted_at IS NULL
          AND ${switchOn(sql, sql`s.pending_enabled`, sql`t.enabled`)} AS configured_on,
        a.owner_person_id, a.agent_id IS NOT NULL AND l.agent_id IS NOT NULL AS lead_active,
        COALESCE(o.paused, 0) = 1 AS company_paused
      FROM kin_schedules s
      LEFT JOIN (${nativeTasks(sql)}) t ON t.task_id = s.task_id
      LEFT JOIN kin_agents a ON a.org_id = s.org_id AND a.agent_id = s.agent_id
        AND a.role = 'lead' AND a.retired_at IS NULL
      LEFT JOIN kin_leads l ON l.org_id = a.org_id AND l.agent_id = a.agent_id
      LEFT JOIN kin_org_state o ON o.org_id = s.org_id
    ) configured
  ) live_state`;

/** In-flight runs keep their native snapshot; the lead, company and deletion gates are separate. */
export const runnable = Effect.fn("KinScheduleLive.runnable")(function* (
  sql: SqlClient.SqlClient,
  schedule: {
    readonly orgId: string;
    readonly saidBy: string;
    readonly audience: string;
    readonly pendingEnabled: number | null;
  },
  task: Pick<NativeTask, "enabled">,
) {
  const [row] = yield* sql<{ allowed: number }>`SELECT
    ${switchOn(sql, sql`${schedule.pendingEnabled}`, sql`${task.enabled}`)}
    AND (${schedule.audience} <> 'shared' OR
      ${setterAllowed(sql, sql`${schedule.orgId}`, sql`${schedule.saidBy}`)}) AS allowed`;
  return row?.allowed === 1;
});
