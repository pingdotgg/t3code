import * as NodeSqlite from "node:sqlite";

import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  type DesktopLegacyT3ImportResult,
  type DesktopLegacyT3ImportState,
} from "@t3tools/contracts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { LEGACY_T3_HOME_DIR_NAME } from "@t3tools/shared/zeroHome";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import { applyLanguage } from "../i18n/messages.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopSnapShot from "../snapShot/DesktopSnapShot.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

const IMPORTED_MARKER_FILE = "legacy-t3-imported-at";
const BACKEND_RESTART_READY_TIMEOUT = Duration.minutes(1);

// Volatile auth, live runtime, and trigger tables are cleared on Zero's copied snapshot so Zero
// keeps its own sessions/devices and does not auto-resume T3 Code's active work.
const CLEARED_IMPORT_TABLES = [
  "auth_sessions",
  "auth_pairing_links",
  "auth_connect_devices",
  "peer_environment_links",
  "provider_session_runtime",
  "orchestration_v2_effect_outbox",
  "orchestration_v2_thread_launch_workflows",
  "orchestration_command_receipts",
  "orchestration_v2_projection_provider_session_bindings",
  "pending_settle_scripts",
  "scheduled_task_webhook_pending",
  "scheduled_task_webhook_relay_deliveries",
  "workflow_waits",
  "workflow_mail",
  "workflow_pool_places",
  "workflow_triggers",
  "workflow_hooks",
  "projection_pending_approvals",
  "projection_thread_sessions",
] as const;

const IMPORT_PAUSED_REASON = "Paused during Zero import.";
const IMPORT_STOPPED_REASON = "Stopped during Zero import.";

const COPY_STATE_FILES = ["settings.json", "keybindings.json", "keybindings-migrations"] as const;
const COPY_STATE_DIRS = ["attachments", "themes"] as const;

const decodeClientSettingsDocument = Schema.decodeEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeClientSettingsValue = Schema.decodeUnknownEffect(ClientSettingsSchema);

const { logInfo, logWarning } = makeComponentLogger("desktop-legacy-t3-import");

export class DesktopLegacyT3ImportUnavailableError extends Schema.TaggedError<DesktopLegacyT3ImportUnavailableError>()(
  "DesktopLegacyT3ImportUnavailableError",
  {
    reason: Schema.String,
  },
) {
  override get message() {
    return this.reason;
  }
}

export class DesktopLegacyT3ImportError extends Schema.TaggedError<DesktopLegacyT3ImportError>()(
  "DesktopLegacyT3ImportError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Failed to import T3 Code data during ${this.operation}.`;
  }
}

export class DesktopLegacyT3Import extends Context.Service<
  DesktopLegacyT3Import,
  {
    readonly getState: Effect.Effect<DesktopLegacyT3ImportState>;
    readonly importData: Effect.Effect<
      DesktopLegacyT3ImportResult,
      DesktopLegacyT3ImportUnavailableError | DesktopLegacyT3ImportError
    >;
  }
>()("@t3tools/desktop/app/DesktopLegacyT3Import") {}

interface DatabaseCounts {
  readonly projectCount: number;
  readonly threadCount: number;
}

function readDatabaseCountsSync(databasePath: string): DatabaseCounts {
  const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 1000");
    const tableNames = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as ReadonlyArray<{
          readonly name?: unknown;
        }>
      )
        .map((row) => row.name)
        .filter((name): name is string => typeof name === "string"),
    );

    let projectCount = 0;
    if (tableNames.has("projection_projects")) {
      const row = db
        .prepare("SELECT COUNT(*) AS count FROM projection_projects WHERE deleted_at IS NULL")
        .get() as { readonly count?: unknown } | undefined;
      projectCount = Number(row?.count ?? 0);
    }

    let threadCount = 0;
    if (tableNames.has("orchestration_v2_projection_threads")) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM orchestration_v2_projection_threads
           WHERE deleted_at IS NULL
             AND json_extract(payload_json, '$.deletedAt') IS NULL
             AND json_extract(payload_json, '$.archivedAt') IS NULL`,
        )
        .get() as { readonly count?: unknown } | undefined;
      threadCount = Number(row?.count ?? 0);
    } else if (tableNames.has("projection_threads")) {
      const row = db
        .prepare("SELECT COUNT(*) AS count FROM projection_threads WHERE deleted_at IS NULL")
        .get() as { readonly count?: unknown } | undefined;
      threadCount = Number(row?.count ?? 0);
    }

    return {
      projectCount: Number.isFinite(projectCount) ? Math.max(0, Math.trunc(projectCount)) : 0,
      threadCount: Number.isFinite(threadCount) ? Math.max(0, Math.trunc(threadCount)) : 0,
    };
  } finally {
    db.close();
  }
}

async function snapshotSqliteReadOnly(sourcePath: string, destinationPath: string): Promise<void> {
  const sourceDb = new NodeSqlite.DatabaseSync(sourcePath, { readOnly: true });
  try {
    sourceDb.exec("PRAGMA busy_timeout = 5000");
    await NodeSqlite.backup(sourceDb, destinationPath);
  } finally {
    sourceDb.close();
  }
}

function getTableColumns(db: NodeSqlite.DatabaseSync, tableName: string): ReadonlySet<string> {
  return new Set(
    (
      db.prepare(`PRAGMA table_info("${tableName}")`).all() as ReadonlyArray<{
        readonly name?: unknown;
      }>
    )
      .map((row) => row.name)
      .filter((name): name is string => typeof name === "string"),
  );
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pauseScheduledTasksSync(db: NodeSqlite.DatabaseSync, importedAt: string): void {
  const columns = getTableColumns(db, "scheduled_tasks");
  const assignments: Array<string> = [];
  const params: Array<string | number | null> = [];
  if (columns.has("enabled")) assignments.push("enabled = 0");
  if (columns.has("next_run_at")) assignments.push("next_run_at = NULL");
  if (columns.has("updated_at")) {
    assignments.push("updated_at = ?");
    params.push(importedAt);
  }
  if (columns.has("last_run_status")) {
    if (columns.has("last_run_error")) {
      assignments.push(
        "last_run_error = CASE WHEN last_run_status = 'running' THEN COALESCE(last_run_error, ?) ELSE last_run_error END",
      );
      params.push(IMPORT_PAUSED_REASON);
    }
    assignments.push(
      "last_run_status = CASE WHEN last_run_status = 'running' THEN 'failed' ELSE last_run_status END",
    );
  }
  if (columns.has("pending_outcome_thread_id")) {
    assignments.push("pending_outcome_thread_id = NULL");
  }
  if (columns.has("pending_outcome_message_id")) {
    assignments.push("pending_outcome_message_id = NULL");
  }
  if (assignments.length > 0) {
    db.prepare(`UPDATE scheduled_tasks SET ${assignments.join(", ")}`).run(...params);
  }
}

function stopActiveWorkflowsSync(
  db: NodeSqlite.DatabaseSync,
  tableNames: ReadonlySet<string>,
  importedAt: string,
): void {
  if (tableNames.has("workflow_runs")) {
    const columns = getTableColumns(db, "workflow_runs");
    if (columns.has("status")) {
      // Mark as "stopped" rather than "cancelled" so WorkflowStore.runsToEnd does not run onEnd hooks.
      const assignments = ["status = 'stopped'"];
      const params: Array<string | number> = [];
      if (columns.has("ended_at")) {
        assignments.push("ended_at = COALESCE(ended_at, ?)");
        params.push(importedAt);
      }
      if (columns.has("updated_at")) {
        assignments.push("updated_at = ?");
        params.push(importedAt);
      }
      if (columns.has("held")) {
        assignments.push("held = 1");
      }
      if (columns.has("detail")) {
        assignments.push("detail = COALESCE(detail, ?)");
        params.push(IMPORT_STOPPED_REASON);
      }
      const where = columns.has("ended_at")
        ? "ended_at IS NULL OR status IN ('running', 'waiting', 'paused')"
        : "status IN ('running', 'waiting', 'paused')";
      db.prepare(`UPDATE workflow_runs SET ${assignments.join(", ")} WHERE ${where}`).run(
        ...params,
      );
    }
  }
  if (tableNames.has("workflow_steps")) {
    const columns = getTableColumns(db, "workflow_steps");
    if (columns.has("status")) {
      const assignments = ["status = 'failed'"];
      const params: Array<string> = [];
      if (columns.has("ended_at")) {
        assignments.push("ended_at = COALESCE(ended_at, ?)");
        params.push(importedAt);
      }
      if (columns.has("detail")) {
        assignments.push("detail = COALESCE(detail, ?)");
        params.push(IMPORT_STOPPED_REASON);
      }
      const where = columns.has("ended_at")
        ? "ended_at IS NULL OR status = 'running'"
        : "status = 'running'";
      db.prepare(`UPDATE workflow_steps SET ${assignments.join(", ")} WHERE ${where}`).run(
        ...params,
      );
    }
  }
}

function stopProjectionWorkSync(
  db: NodeSqlite.DatabaseSync,
  tableNames: ReadonlySet<string>,
  importedAt: string,
): void {
  const nonTerminalRunStatuses = new Set(["queued", "preparing", "starting", "running", "waiting"]);
  const nonTerminalSubagentStatuses = new Set(["pending", "running", "waiting"]);

  if (tableNames.has("orchestration_v2_projection_runs")) {
    const columns = getTableColumns(db, "orchestration_v2_projection_runs");
    if (columns.has("run_id") && columns.has("status")) {
      const hasCompletedAt = columns.has("completed_at");
      const hasPayload = columns.has("payload_json");
      const selectCols = [
        "run_id",
        "status",
        ...(hasCompletedAt ? ["completed_at"] : []),
        ...(hasPayload ? ["payload_json"] : []),
      ];
      const where = hasPayload
        ? `status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
           OR (json_valid(payload_json) AND json_type(payload_json, '$.delegatedCompletion.delivery') = 'object')`
        : `status IN ('queued', 'preparing', 'starting', 'running', 'waiting')`;
      const rows = db
        .prepare(
          `SELECT ${selectCols.join(", ")} FROM orchestration_v2_projection_runs WHERE ${where}`,
        )
        .all() as ReadonlyArray<{
        readonly run_id?: unknown;
        readonly status?: unknown;
        readonly completed_at?: unknown;
        readonly payload_json?: unknown;
      }>;
      const updateCols = [
        "status = ?",
        ...(hasCompletedAt ? ["completed_at = ?"] : []),
        ...(hasPayload ? ["payload_json = ?"] : []),
      ];
      const update = db.prepare(
        `UPDATE orchestration_v2_projection_runs SET ${updateCols.join(", ")} WHERE run_id = ?`,
      );
      for (const row of rows) {
        if (typeof row.run_id !== "string" || typeof row.status !== "string") continue;
        const stopRun = nonTerminalRunStatuses.has(row.status);
        const nextStatus = stopRun ? "cancelled" : row.status;
        const existingCompletedAt = typeof row.completed_at === "string" ? row.completed_at : null;
        const nextCompletedAt = stopRun ? (existingCompletedAt ?? importedAt) : existingCompletedAt;
        let nextPayload = typeof row.payload_json === "string" ? row.payload_json : null;
        const payload = parseJsonObject(row.payload_json);
        if (payload !== null) {
          if (stopRun) {
            payload.status = "cancelled";
            payload.completedAt = payload.completedAt ?? importedAt;
            payload.activeAttemptId = null;
            payload.queuePosition = null;
            delete payload.queueHeld;
            delete payload.steerWhenReadyRunId;
            delete payload.restartContinuationOfRunId;
          }
          if (isPlainRecord(payload.delegatedCompletion)) {
            payload.delegatedCompletion = {
              ...payload.delegatedCompletion,
              delivery: null,
              disposition: "stopped",
            };
          }
          nextPayload = JSON.stringify(payload);
        }
        const params: Array<string | null> = [nextStatus];
        if (hasCompletedAt) params.push(nextCompletedAt);
        if (hasPayload) params.push(nextPayload);
        params.push(row.run_id);
        update.run(...params);
      }
    }
  }

  const cancelStatusTable = (input: {
    readonly table: string;
    readonly idColumn: string;
    readonly statuses: ReadonlyArray<string>;
    readonly timestampColumn?: "completed_at" | "resolved_at" | "updated_at";
    readonly payloadTimestampKey: "completedAt" | "resolvedAt";
    readonly clearStreaming?: boolean;
  }) => {
    if (!tableNames.has(input.table)) return;
    const columns = getTableColumns(db, input.table);
    if (!columns.has(input.idColumn) || !columns.has("status")) return;
    const hasCompletedAt =
      input.timestampColumn !== undefined && columns.has(input.timestampColumn);
    const hasUpdatedAt = columns.has("updated_at");
    const hasPayload = columns.has("payload_json");
    const selectCols = [
      input.idColumn,
      ...(hasCompletedAt && input.timestampColumn ? [input.timestampColumn] : []),
      ...(hasPayload ? ["payload_json"] : []),
    ];
    const statusList = input.statuses.map((status) => `'${status}'`).join(", ");
    const rows = db
      .prepare(
        `SELECT ${selectCols.join(", ")} FROM "${input.table}" WHERE status IN (${statusList})`,
      )
      .all() as ReadonlyArray<Record<string, unknown>>;
    const updateCols = [
      "status = 'cancelled'",
      ...(hasCompletedAt && input.timestampColumn && input.timestampColumn !== "updated_at"
        ? [`${input.timestampColumn} = ?`]
        : []),
      ...(hasUpdatedAt ? ["updated_at = ?"] : []),
      ...(hasPayload ? ["payload_json = ?"] : []),
    ];
    const update = db.prepare(
      `UPDATE "${input.table}" SET ${updateCols.join(", ")} WHERE "${input.idColumn}" = ?`,
    );
    for (const row of rows) {
      const id = row[input.idColumn];
      if (typeof id !== "string") continue;
      let nextPayload = typeof row.payload_json === "string" ? row.payload_json : null;
      const payload = parseJsonObject(row.payload_json);
      if (payload !== null) {
        payload.status = "cancelled";
        payload[input.payloadTimestampKey] = payload[input.payloadTimestampKey] ?? importedAt;
        if (hasUpdatedAt || "updatedAt" in payload) {
          payload.updatedAt = importedAt;
        }
        if (input.clearStreaming && "streaming" in payload) {
          payload.streaming = false;
        }
        nextPayload = JSON.stringify(payload);
      }
      const params: Array<string | null> = [];
      if (hasCompletedAt && input.timestampColumn && input.timestampColumn !== "updated_at") {
        const existingTs = row[input.timestampColumn];
        params.push(typeof existingTs === "string" ? existingTs : importedAt);
      }
      if (hasUpdatedAt) params.push(importedAt);
      if (hasPayload) params.push(nextPayload);
      params.push(id);
      update.run(...params);
    }
  };

  cancelStatusTable({
    table: "orchestration_v2_projection_run_attempts",
    idColumn: "attempt_id",
    statuses: ["pending", "running"],
    payloadTimestampKey: "completedAt",
  });
  cancelStatusTable({
    table: "orchestration_v2_projection_nodes",
    idColumn: "node_id",
    statuses: ["pending", "starting", "running", "waiting"],
    timestampColumn: "completed_at",
    payloadTimestampKey: "completedAt",
  });
  cancelStatusTable({
    table: "orchestration_v2_projection_provider_turns",
    idColumn: "provider_turn_id",
    statuses: ["pending", "running"],
    timestampColumn: "completed_at",
    payloadTimestampKey: "completedAt",
  });
  cancelStatusTable({
    table: "orchestration_v2_projection_runtime_requests",
    idColumn: "request_id",
    statuses: ["pending"],
    timestampColumn: "resolved_at",
    payloadTimestampKey: "resolvedAt",
  });
  cancelStatusTable({
    table: "orchestration_v2_projection_turn_items",
    idColumn: "turn_item_id",
    statuses: ["pending", "running", "waiting"],
    timestampColumn: "updated_at",
    payloadTimestampKey: "completedAt",
    clearStreaming: true,
  });

  if (tableNames.has("orchestration_v2_projection_messages")) {
    const columns = getTableColumns(db, "orchestration_v2_projection_messages");
    if (columns.has("message_id") && columns.has("streaming")) {
      const hasUpdatedAt = columns.has("updated_at");
      const hasPayload = columns.has("payload_json");
      const selectCols = ["message_id", ...(hasPayload ? ["payload_json"] : [])];
      const rows = db
        .prepare(
          `SELECT ${selectCols.join(", ")} FROM orchestration_v2_projection_messages WHERE streaming = 1`,
        )
        .all() as ReadonlyArray<{
        readonly message_id?: unknown;
        readonly payload_json?: unknown;
      }>;
      const updateCols = [
        "streaming = 0",
        ...(hasUpdatedAt ? ["updated_at = ?"] : []),
        ...(hasPayload ? ["payload_json = ?"] : []),
      ];
      const update = db.prepare(
        `UPDATE orchestration_v2_projection_messages SET ${updateCols.join(", ")} WHERE message_id = ?`,
      );
      for (const row of rows) {
        if (typeof row.message_id !== "string") continue;
        let nextPayload = typeof row.payload_json === "string" ? row.payload_json : null;
        const payload = parseJsonObject(row.payload_json);
        if (payload !== null) {
          payload.streaming = false;
          payload.updatedAt = importedAt;
          nextPayload = JSON.stringify(payload);
        }
        const params: Array<string | null> = [];
        if (hasUpdatedAt) params.push(importedAt);
        if (hasPayload) params.push(nextPayload);
        params.push(row.message_id);
        update.run(...params);
      }
    }
  }

  if (tableNames.has("orchestration_v2_projection_provider_sessions")) {
    const columns = getTableColumns(db, "orchestration_v2_projection_provider_sessions");
    if (columns.has("provider_session_id") && columns.has("status")) {
      const hasUpdatedAt = columns.has("updated_at");
      const hasPayload = columns.has("payload_json");
      const selectCols = ["provider_session_id", ...(hasPayload ? ["payload_json"] : [])];
      const where = hasPayload
        ? `status NOT IN ('stopped', 'error')
           OR (json_valid(payload_json) AND json_array_length(payload_json, '$.extensionStatuses') > 0)`
        : `status NOT IN ('stopped', 'error')`;
      const rows = db
        .prepare(
          `SELECT ${selectCols.join(", ")} FROM orchestration_v2_projection_provider_sessions WHERE ${where}`,
        )
        .all() as ReadonlyArray<{
        readonly provider_session_id?: unknown;
        readonly payload_json?: unknown;
      }>;
      const updateCols = [
        "status = 'stopped'",
        ...(hasUpdatedAt ? ["updated_at = ?"] : []),
        ...(hasPayload ? ["payload_json = ?"] : []),
      ];
      const update = db.prepare(
        `UPDATE orchestration_v2_projection_provider_sessions SET ${updateCols.join(", ")} WHERE provider_session_id = ?`,
      );
      for (const row of rows) {
        if (typeof row.provider_session_id !== "string") continue;
        let nextPayload = typeof row.payload_json === "string" ? row.payload_json : null;
        const payload = parseJsonObject(row.payload_json);
        if (payload !== null) {
          payload.status = "stopped";
          payload.extensionStatuses = [];
          delete payload.startupPhase;
          delete payload.startupPhaseThreadId;
          payload.updatedAt = importedAt;
          nextPayload = JSON.stringify(payload);
        }
        const params: Array<string | null> = [];
        if (hasUpdatedAt) params.push(importedAt);
        if (hasPayload) params.push(nextPayload);
        params.push(row.provider_session_id);
        update.run(...params);
      }
    }
  }

  if (tableNames.has("orchestration_v2_projection_provider_threads")) {
    const columns = getTableColumns(db, "orchestration_v2_projection_provider_threads");
    if (columns.has("provider_thread_id") && columns.has("status")) {
      const hasUpdatedAt = columns.has("updated_at");
      const hasPayload = columns.has("payload_json");
      const selectCols = ["provider_thread_id", "status", ...(hasPayload ? ["payload_json"] : [])];
      const where = hasPayload
        ? `status = 'active'
           OR (json_valid(payload_json) AND (
             json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
             OR json_extract(payload_json, '$.goal.status') = 'active'
           ))`
        : `status = 'active'`;
      const rows = db
        .prepare(
          `SELECT ${selectCols.join(", ")} FROM orchestration_v2_projection_provider_threads WHERE ${where}`,
        )
        .all() as ReadonlyArray<{
        readonly provider_thread_id?: unknown;
        readonly status?: unknown;
        readonly payload_json?: unknown;
      }>;
      const updateCols = [
        "status = ?",
        ...(hasUpdatedAt ? ["updated_at = ?"] : []),
        ...(hasPayload ? ["payload_json = ?"] : []),
      ];
      const update = db.prepare(
        `UPDATE orchestration_v2_projection_provider_threads SET ${updateCols.join(", ")} WHERE provider_thread_id = ?`,
      );
      for (const row of rows) {
        if (typeof row.provider_thread_id !== "string" || typeof row.status !== "string") continue;
        const nextStatus = row.status === "active" ? "idle" : row.status;
        let nextPayload = typeof row.payload_json === "string" ? row.payload_json : null;
        const payload = parseJsonObject(row.payload_json);
        if (payload !== null) {
          payload.status = nextStatus;
          payload.pendingBackgroundTasks = [];
          if (isPlainRecord(payload.goal) && payload.goal.status === "active") {
            const nextGoal: Record<string, unknown> = { ...payload.goal, status: "paused" };
            delete nextGoal.resumeOnWake;
            payload.goal = nextGoal;
          }
          payload.updatedAt = importedAt;
          nextPayload = JSON.stringify(payload);
        }
        const params: Array<string | null> = [nextStatus];
        if (hasUpdatedAt) params.push(importedAt);
        if (hasPayload) params.push(nextPayload);
        params.push(row.provider_thread_id);
        update.run(...params);
      }
    }
  }

  if (tableNames.has("orchestration_v2_projection_subagents")) {
    const columns = getTableColumns(db, "orchestration_v2_projection_subagents");
    if (columns.has("subagent_id") && columns.has("status")) {
      const hasOrigin = columns.has("origin");
      const hasChildThreadId = columns.has("child_thread_id");
      const hasUpdatedAt = columns.has("updated_at");
      const hasDeliveryState = columns.has("completion_delivery_state");
      const hasPayload = columns.has("payload_json");
      const selectCols = [
        "subagent_id",
        "status",
        ...(hasOrigin ? ["origin"] : []),
        ...(hasChildThreadId ? ["child_thread_id"] : []),
        ...(hasPayload ? ["payload_json"] : []),
      ];
      const where = hasPayload
        ? `status IN ('pending', 'running', 'waiting')
           OR (json_valid(payload_json) AND json_extract(payload_json, '$.origin') = 'app_owned' AND (
             json_extract(payload_json, '$.result') IS NULL
             OR json_extract(payload_json, '$.completionDelivery.state') IN ('pending', 'claimed')
           ))`
        : `status IN ('pending', 'running', 'waiting')`;
      const rows = db
        .prepare(
          `SELECT ${selectCols.join(", ")} FROM orchestration_v2_projection_subagents WHERE ${where}`,
        )
        .all() as ReadonlyArray<{
        readonly subagent_id?: unknown;
        readonly status?: unknown;
        readonly origin?: unknown;
        readonly child_thread_id?: unknown;
        readonly payload_json?: unknown;
      }>;
      const latestChildRunStmt =
        tableNames.has("orchestration_v2_projection_runs") && hasChildThreadId
          ? db.prepare(
              `SELECT run_id FROM orchestration_v2_projection_runs
               WHERE thread_id = ?
               ORDER BY ordinal DESC LIMIT 1`,
            )
          : null;
      const updateCols = [
        "status = ?",
        ...(hasUpdatedAt ? ["updated_at = ?"] : []),
        ...(hasDeliveryState ? ["completion_delivery_state = ?"] : []),
        ...(hasPayload ? ["payload_json = ?"] : []),
      ];
      const update = db.prepare(
        `UPDATE orchestration_v2_projection_subagents SET ${updateCols.join(", ")} WHERE subagent_id = ?`,
      );
      for (const row of rows) {
        if (typeof row.subagent_id !== "string" || typeof row.status !== "string") continue;
        const stopSubagent = nonTerminalSubagentStatuses.has(row.status);
        const nextStatus = stopSubagent ? "cancelled" : row.status;
        const payload = parseJsonObject(row.payload_json);
        const isAppOwned =
          row.origin === "app_owned" || (payload !== null && payload.origin === "app_owned");
        let nextDeliveryState: string | null = null;
        let nextPayload = typeof row.payload_json === "string" ? row.payload_json : null;
        if (payload !== null) {
          if (stopSubagent) {
            payload.status = "cancelled";
            payload.completedAt = payload.completedAt ?? importedAt;
          }
          if (isAppOwned) {
            payload.result = payload.result ?? IMPORT_STOPPED_REASON;
            payload.completionDelivery = { state: "disposed", observedByRunId: null };
            nextDeliveryState = "disposed";
            if (
              payload.cancelledRunId === undefined &&
              latestChildRunStmt &&
              typeof row.child_thread_id === "string"
            ) {
              const latestRun = latestChildRunStmt.get(row.child_thread_id) as
                | { readonly run_id?: unknown }
                | undefined;
              if (typeof latestRun?.run_id === "string") {
                payload.cancelledRunId = latestRun.run_id;
              }
            }
          } else if (
            isPlainRecord(payload.completionDelivery) &&
            typeof payload.completionDelivery.state === "string"
          ) {
            nextDeliveryState = payload.completionDelivery.state;
          }
          payload.updatedAt = importedAt;
          nextPayload = JSON.stringify(payload);
        } else if (isAppOwned) {
          nextDeliveryState = "disposed";
        }
        const params: Array<string | null> = [nextStatus];
        if (hasUpdatedAt) params.push(importedAt);
        if (hasDeliveryState) params.push(nextDeliveryState);
        if (hasPayload) params.push(nextPayload);
        params.push(row.subagent_id);
        update.run(...params);
      }
    }
  }

  if (tableNames.has("orchestration_v2_projection_threads")) {
    const columns = getTableColumns(db, "orchestration_v2_projection_threads");
    if (columns.has("thread_id") && columns.has("payload_json")) {
      const hasUpdatedAt = columns.has("updated_at");
      const updateCols = ["payload_json = ?", ...(hasUpdatedAt ? ["updated_at = ?"] : [])];
      const update = db.prepare(
        `UPDATE orchestration_v2_projection_threads SET ${updateCols.join(", ")} WHERE thread_id = ?`,
      );
      const disarmedThreadIds = new Set<string>();

      const armedRows = db
        .prepare(
          `SELECT thread_id, payload_json
           FROM orchestration_v2_projection_threads
           WHERE json_valid(payload_json)
             AND json_extract(payload_json, '$.limitRecovery.autoResume') = 1`,
        )
        .all() as ReadonlyArray<{
        readonly thread_id?: unknown;
        readonly payload_json?: unknown;
      }>;
      for (const row of armedRows) {
        if (typeof row.thread_id !== "string") continue;
        const payload = parseJsonObject(row.payload_json);
        if (payload === null || !isPlainRecord(payload.limitRecovery)) continue;
        payload.limitRecovery = {
          ...payload.limitRecovery,
          autoResume: false,
          snooze: false,
        };
        payload.updatedAt = importedAt;
        const params: Array<string> = [JSON.stringify(payload)];
        if (hasUpdatedAt) params.push(importedAt);
        params.push(row.thread_id);
        update.run(...params);
        disarmedThreadIds.add(row.thread_id);
      }

      if (
        tableNames.has("orchestration_v2_projection_runs") &&
        tableNames.has("orchestration_v2_projection_turn_items")
      ) {
        const runCols = getTableColumns(db, "orchestration_v2_projection_runs");
        const itemCols = getTableColumns(db, "orchestration_v2_projection_turn_items");
        if (
          runCols.has("run_id") &&
          runCols.has("thread_id") &&
          runCols.has("status") &&
          itemCols.has("thread_id") &&
          itemCols.has("run_id") &&
          itemCols.has("type") &&
          itemCols.has("status") &&
          itemCols.has("payload_json")
        ) {
          const orderCols = [
            ...(runCols.has("completed_at")
              ? ["r.completed_at IS NULL DESC", "r.completed_at DESC"]
              : []),
            ...(runCols.has("ordinal") ? ["r.ordinal DESC"] : []),
            "r.run_id DESC",
          ].join(", ");
          const limitRows = db
            .prepare(
              `SELECT
                 t.thread_id,
                 t.payload_json,
                 r.run_id,
                 json_extract(item.payload_json, '$.failure.resetAt') AS reset_at
               FROM orchestration_v2_projection_threads t
               INNER JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id
               INNER JOIN orchestration_v2_projection_turn_items item
                 ON item.thread_id = t.thread_id AND item.run_id = r.run_id
               WHERE r.status = 'failed'
                 AND item.type = 'error'
                 AND item.status = 'failed'
                 AND json_valid(t.payload_json)
                 AND json_valid(item.payload_json)
                 AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
                 AND json_extract(item.payload_json, '$.failure.resetAt') IS NOT NULL
               ORDER BY t.thread_id, ${orderCols}`,
            )
            .all() as ReadonlyArray<{
            readonly thread_id?: unknown;
            readonly payload_json?: unknown;
            readonly run_id?: unknown;
            readonly reset_at?: unknown;
          }>;
          const seenUnarmed = new Set<string>();
          for (const row of limitRows) {
            if (
              typeof row.thread_id !== "string" ||
              typeof row.run_id !== "string" ||
              typeof row.reset_at !== "string" ||
              seenUnarmed.has(row.thread_id)
            ) {
              continue;
            }
            seenUnarmed.add(row.thread_id);
            const payload = parseJsonObject(row.payload_json);
            if (payload === null) continue;
            const existingRecovery = isPlainRecord(payload.limitRecovery)
              ? payload.limitRecovery
              : null;
            if (
              disarmedThreadIds.has(row.thread_id) &&
              existingRecovery?.runId === row.run_id &&
              existingRecovery?.resetAt === row.reset_at
            ) {
              continue;
            }
            payload.limitRecovery = {
              runId: row.run_id,
              resetAt: row.reset_at,
              autoResume: false,
              snooze: false,
            };
            payload.updatedAt = importedAt;
            const params: Array<string> = [JSON.stringify(payload)];
            if (hasUpdatedAt) params.push(importedAt);
            params.push(row.thread_id);
            update.run(...params);
          }
        }
      }
    }
  }
}

function sanitizeStagedDatabaseSync(stagedPath: string, importedAt: string): void {
  const db = new NodeSqlite.DatabaseSync(stagedPath);
  try {
    const tableNames = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as ReadonlyArray<{
          readonly name?: unknown;
        }>
      )
        .map((row) => row.name)
        .filter((name): name is string => typeof name === "string"),
    );

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of CLEARED_IMPORT_TABLES) {
        if (tableNames.has(table)) {
          db.exec(`DELETE FROM "${table}"`);
        }
      }
      if (tableNames.has("scheduled_tasks")) {
        pauseScheduledTasksSync(db, importedAt);
      }
      stopActiveWorkflowsSync(db, tableNames, importedAt);
      stopProjectionWorkSync(db, tableNames, importedAt);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

const decodeClientSettingsJson = Effect.fnUntraced(function* (raw: string) {
  const document = yield* decodeClientSettingsDocument(raw);
  return yield* decodeClientSettingsValue(
    Object.hasOwn(document, "settings") ? document.settings : document,
  );
});

const emptyState = (sourcePath: string): DesktopLegacyT3ImportState => ({
  available: false,
  sourcePath,
  projectCount: 0,
  threadCount: 0,
  hasSettings: false,
  hasKeybindings: false,
  hasThemes: false,
  hasWorkflows: false,
  alreadyImported: false,
});

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const clientSettingsService = yield* DesktopClientSettings.DesktopClientSettings;
  const backendPool = yield* DesktopBackendPool.DesktopBackendPool;
  const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const electronApp = yield* Effect.serviceOption(ElectronApp.ElectronApp);
  const snapShot = yield* Effect.serviceOption(DesktopSnapShot.DesktopSnapShot);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const mutex = yield* Semaphore.make(1);

  const sourceBaseDir = path.join(environment.homeDirectory, LEGACY_T3_HOME_DIR_NAME);
  const sourceStateDir = path.join(sourceBaseDir, "userdata");
  const sourceWorkflowsDir = path.join(sourceBaseDir, "workflows");

  const comparablePath = (targetPath: string) =>
    fileSystem.realPath(targetPath).pipe(
      Effect.orElseSucceed(() => path.resolve(targetPath)),
      Effect.map((resolved) =>
        environment.platform === "linux" ? resolved : resolved.toLowerCase(),
      ),
    );

  const directoryHasEntries = (dirPath: string) =>
    fileSystem.readDirectory(dirPath).pipe(
      Effect.map((entries) => entries.some((entry) => !entry.startsWith("."))),
      Effect.orElseSucceed(() => false),
    );

  const removeSqliteSidecars = (databasePath: string) =>
    Effect.forEach(
      ["-wal", "-shm"],
      (suffix) =>
        fileSystem.remove(`${databasePath}${suffix}`, { force: true }).pipe(Effect.ignore),
      { discard: true },
    );

  const inspect = Effect.fn("desktop.legacyT3Import.inspect")(function* () {
    const desktopSettings = yield* appSettings.get;
    if (
      !desktopSettings.localEnvironmentEnabled ||
      (desktopSettings.wslOnly && desktopSettings.wslBackendEnabled)
    ) {
      return emptyState(sourceStateDir);
    }

    const sourceExists = yield* fileSystem
      .exists(sourceStateDir)
      .pipe(Effect.orElseSucceed(() => false));
    if (!sourceExists) {
      return emptyState(sourceStateDir);
    }

    const [canonicalSource, canonicalDestination] = yield* Effect.all([
      comparablePath(sourceStateDir),
      comparablePath(environment.stateDir),
    ]);
    if (canonicalSource === canonicalDestination) {
      return emptyState(sourceStateDir);
    }

    const sourceV2DbPath = path.join(sourceStateDir, "statev2.sqlite");
    const sourceV1DbPath = path.join(sourceStateDir, "state.sqlite");
    const [
      hasV2Db,
      hasV1Db,
      hasServerSettings,
      hasClientSettings,
      hasKeybindings,
      hasThemes,
      hasWorkflows,
      alreadyImported,
    ] = yield* Effect.all([
      fileSystem.exists(sourceV2DbPath).pipe(Effect.orElseSucceed(() => false)),
      fileSystem.exists(sourceV1DbPath).pipe(Effect.orElseSucceed(() => false)),
      fileSystem
        .exists(path.join(sourceStateDir, "settings.json"))
        .pipe(Effect.orElseSucceed(() => false)),
      fileSystem
        .exists(path.join(sourceStateDir, "client-settings.json"))
        .pipe(Effect.orElseSucceed(() => false)),
      fileSystem
        .exists(path.join(sourceStateDir, "keybindings.json"))
        .pipe(Effect.orElseSucceed(() => false)),
      directoryHasEntries(path.join(sourceStateDir, "themes")),
      directoryHasEntries(sourceWorkflowsDir),
      fileSystem
        .exists(path.join(environment.stateDir, IMPORTED_MARKER_FILE))
        .pipe(Effect.orElseSucceed(() => false)),
    ]);

    const counts = hasV2Db
      ? yield* Effect.try({
          try: () => readDatabaseCountsSync(sourceV2DbPath),
          catch: (cause) =>
            new DesktopLegacyT3ImportError({ operation: "inspect-database", cause }),
        }).pipe(
          Effect.catch((cause) =>
            logWarning("could not inspect legacy T3 Code database", {
              sourceV2DbPath,
              error: String(cause),
            }).pipe(Effect.as({ projectCount: 0, threadCount: 0 })),
          ),
        )
      : { projectCount: 0, threadCount: 0 };

    const hasSettings = hasServerSettings || hasClientSettings;
    const available =
      counts.projectCount > 0 ||
      counts.threadCount > 0 ||
      hasV2Db ||
      hasV1Db ||
      hasSettings ||
      hasKeybindings ||
      hasThemes ||
      hasWorkflows;

    return {
      available,
      sourcePath: sourceStateDir,
      projectCount: counts.projectCount,
      threadCount: counts.threadCount,
      hasSettings,
      hasKeybindings,
      hasThemes,
      hasWorkflows,
      alreadyImported,
    } satisfies DesktopLegacyT3ImportState;
  });

  const copyDirectoryContents = Effect.fn("desktop.legacyT3Import.copyDirectoryContents")(
    function* (sourceDir: string, destinationDir: string) {
      const exists = yield* fileSystem.exists(sourceDir).pipe(Effect.orElseSucceed(() => false));
      if (!exists) return;
      yield* fileSystem.makeDirectory(destinationDir, { recursive: true });
      const entries = yield* fileSystem.readDirectory(sourceDir);
      for (const entry of entries) {
        const srcEntry = path.join(sourceDir, entry);
        const dstEntry = path.join(destinationDir, entry);
        yield* fileSystem.copy(srcEntry, dstEntry, { overwrite: true });
      }
    },
  );

  const importData = mutex.withPermits(1)(
    Effect.gen(function* () {
      const state = yield* inspect();
      if (!state.available) {
        return yield* new DesktopLegacyT3ImportUnavailableError({
          reason: `No importable T3 Code data was found in ${sourceStateDir}.`,
        });
      }

      const suffix = (yield* random.uuidV4()).replaceAll("-", "");
      const stagingDir = path.join(environment.stateDir, `.legacy-t3-import-${suffix}`);
      const backupDir = path.join(environment.stateDir, `.legacy-t3-backup-${suffix}`);
      let preserveBackupDir = false;
      const sourceV2DbPath = path.join(sourceStateDir, "statev2.sqlite");
      const sourceV1DbPath = path.join(sourceStateDir, "state.sqlite");
      const importedAt = DateTime.formatIso(yield* DateTime.now);

      const wrapError =
        (operation: string) =>
        <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.mapError((cause) => new DesktopLegacyT3ImportError({ operation, cause })),
          );

      const movePath = (from: string, to: string) =>
        fileSystem
          .rename(from, to)
          .pipe(
            Effect.catch(() =>
              fileSystem
                .copy(from, to, { overwrite: true })
                .pipe(Effect.andThen(fileSystem.remove(from, { recursive: true, force: true }))),
            ),
          );

      return yield* Effect.gen(function* () {
        yield* fileSystem.makeDirectory(stagingDir, { recursive: true }).pipe(wrapError("stage"));

        const hasV2Db = yield* fileSystem
          .exists(sourceV2DbPath)
          .pipe(Effect.orElseSucceed(() => false));
        const hasV1Db =
          !hasV2Db &&
          (yield* fileSystem.exists(sourceV1DbPath).pipe(Effect.orElseSucceed(() => false)));

        const stagedV2DbPath = path.join(stagingDir, "statev2.sqlite");
        const stagedV1DbPath = path.join(stagingDir, "state.sqlite");

        if (hasV2Db) {
          yield* Effect.tryPromise({
            try: () => snapshotSqliteReadOnly(sourceV2DbPath, stagedV2DbPath),
            catch: (cause) =>
              new DesktopLegacyT3ImportError({ operation: "snapshot-database", cause }),
          });
          yield* Effect.try({
            try: () => sanitizeStagedDatabaseSync(stagedV2DbPath, importedAt),
            catch: (cause) =>
              new DesktopLegacyT3ImportError({ operation: "sanitize-database", cause }),
          });
          yield* removeSqliteSidecars(stagedV2DbPath);
        } else if (hasV1Db) {
          yield* Effect.tryPromise({
            try: () => snapshotSqliteReadOnly(sourceV1DbPath, stagedV1DbPath),
            catch: (cause) =>
              new DesktopLegacyT3ImportError({ operation: "snapshot-legacy-database", cause }),
          });
          yield* Effect.try({
            try: () => sanitizeStagedDatabaseSync(stagedV1DbPath, importedAt),
            catch: (cause) =>
              new DesktopLegacyT3ImportError({ operation: "sanitize-legacy-database", cause }),
          });
          yield* removeSqliteSidecars(stagedV1DbPath);
        }

        const stagedFiles: Array<{
          readonly staged: string;
          readonly destination: string;
          readonly backupName: string;
        }> = [];
        for (const fileName of COPY_STATE_FILES) {
          const sourceFile = path.join(sourceStateDir, fileName);
          if (yield* fileSystem.exists(sourceFile).pipe(Effect.orElseSucceed(() => false))) {
            const stagedFile = path.join(stagingDir, fileName);
            yield* fileSystem.copyFile(sourceFile, stagedFile).pipe(wrapError(`stage-${fileName}`));
            stagedFiles.push({
              staged: stagedFile,
              destination: path.join(environment.stateDir, fileName),
              backupName: `file-${fileName}`,
            });
          }
        }

        const stagedDirs: Array<{
          readonly staged: string;
          readonly destination: string;
          readonly name: string;
        }> = [];
        for (const dirName of COPY_STATE_DIRS) {
          const sourceDir = path.join(sourceStateDir, dirName);
          if (yield* fileSystem.exists(sourceDir).pipe(Effect.orElseSucceed(() => false))) {
            const stagedDir = path.join(stagingDir, dirName);
            yield* copyDirectoryContents(sourceDir, stagedDir).pipe(wrapError(`stage-${dirName}`));
            stagedDirs.push({
              staged: stagedDir,
              destination: path.join(environment.stateDir, dirName),
              name: dirName,
            });
          }
        }

        const hasWorkflows = yield* fileSystem
          .exists(sourceWorkflowsDir)
          .pipe(Effect.orElseSucceed(() => false));
        if (hasWorkflows) {
          const stagedWorkflowsDir = path.join(stagingDir, "workflows");
          yield* copyDirectoryContents(sourceWorkflowsDir, stagedWorkflowsDir).pipe(
            wrapError("stage-workflows"),
          );
          stagedDirs.push({
            staged: stagedWorkflowsDir,
            destination: path.join(environment.baseDir, "workflows"),
            name: "workflows",
          });
        }

        const sourceClientSettingsPath = path.join(sourceStateDir, "client-settings.json");
        const importedClientSettings = yield* fileSystem
          .readFileString(sourceClientSettingsPath)
          .pipe(Effect.flatMap(decodeClientSettingsJson), Effect.option);
        const existingClientSettings = yield* clientSettingsService.get.pipe(
          Effect.orElseSucceed(() => Option.none<ClientSettings>()),
        );
        const baseClientSettings = Option.getOrElse(importedClientSettings, () =>
          Option.getOrElse(existingClientSettings, () => DEFAULT_CLIENT_SETTINGS),
        );
        const nextClientSettings: ClientSettings = {
          ...baseClientSettings,
          onboardingCompletedAt: baseClientSettings.onboardingCompletedAt ?? importedAt,
        };

        const primaryBackend = yield* backendPool.primary;
        const targetV2DbPath = path.join(environment.stateDir, "statev2.sqlite");
        const targetV1DbPath = path.join(environment.stateDir, "state.sqlite");
        const targetClientSettingsPath = environment.clientSettingsPath;
        const rollbackActions: Array<Effect.Effect<boolean>> = [];
        let hadClientSettingsFile = false;
        let clientSettingsChanged = false;
        let backendStarted = false;
        let v2DbBackedUp = false;
        let v1DbBackedUp = false;

        const backupExistingPath = Effect.fn("desktop.legacyT3Import.backupExistingPath")(
          function* (targetPath: string, backupName: string) {
            const exists = yield* fileSystem
              .exists(targetPath)
              .pipe(Effect.orElseSucceed(() => false));
            if (exists) {
              const backupPath = path.join(backupDir, backupName);
              yield* movePath(targetPath, backupPath);
              rollbackActions.push(
                fileSystem.remove(targetPath, { recursive: true, force: true }).pipe(
                  Effect.andThen(movePath(backupPath, targetPath)),
                  Effect.as(true),
                  Effect.catch((error) =>
                    logWarning("failed to restore backup during T3 Code import rollback", {
                      targetPath,
                      backupPath,
                      backupDir,
                      error: String(error),
                    }).pipe(Effect.as(false)),
                  ),
                ),
              );
              return true;
            }
            rollbackActions.push(
              fileSystem
                .remove(targetPath, { recursive: true, force: true })
                .pipe(Effect.ignore, Effect.as(true)),
            );
            return false;
          },
        );

        const backupSqliteWithSidecars = Effect.fn(
          "desktop.legacyT3Import.backupSqliteWithSidecars",
        )(function* (databasePath: string, backupPrefix: string) {
          yield* backupExistingPath(databasePath, backupPrefix);
          for (const sidecar of ["-wal", "-shm"] as const) {
            const sidecarPath = `${databasePath}${sidecar}`;
            if (yield* fileSystem.exists(sidecarPath).pipe(Effect.orElseSucceed(() => false))) {
              yield* backupExistingPath(sidecarPath, `${backupPrefix}${sidecar}`);
            }
          }
        });

        const rollbackImport = Effect.gen(function* () {
          preserveBackupDir = true;
          if (backendStarted) {
            yield* primaryBackend.stop().pipe(Effect.ignore);
          }
          // Remove fresh WAL/SHM sidecars only for databases already moved into backupDir.
          if (v2DbBackedUp) {
            yield* removeSqliteSidecars(targetV2DbPath);
          }
          if (v1DbBackedUp) {
            yield* removeSqliteSidecars(targetV1DbPath);
          }
          let allRestored = true;
          for (const action of rollbackActions.toReversed()) {
            const restored = yield* action;
            if (!restored) {
              allRestored = false;
            }
          }
          if (allRestored) {
            preserveBackupDir = false;
          } else {
            yield* logWarning("preserving T3 Code import backup directory after partial rollback", {
              backupDir,
            });
          }
          if (clientSettingsChanged) {
            const restoredSettings = Option.getOrElse(
              existingClientSettings,
              () => DEFAULT_CLIENT_SETTINGS,
            );
            if (Option.isSome(existingClientSettings)) {
              yield* clientSettingsService.set(existingClientSettings.value).pipe(Effect.ignore);
            } else if (!hadClientSettingsFile) {
              yield* fileSystem
                .remove(targetClientSettingsPath, { force: true })
                .pipe(Effect.ignore);
            }
            if (Option.isSome(snapShot)) {
              yield* snapShot.value.configure(restoredSettings).pipe(Effect.ignore);
            }
            if (Option.isSome(electronApp)) {
              yield* applyLanguage(restoredSettings.language).pipe(
                Effect.provideService(ElectronApp.ElectronApp, electronApp.value),
                Effect.ignore,
              );
            }
          }
          yield* localAuth.clearCachedToken.pipe(Effect.ignore);
          yield* primaryBackend.start.pipe(
            Effect.andThen(primaryBackend.waitForReady(BACKEND_RESTART_READY_TIMEOUT)),
            Effect.ignore,
          );
        });

        yield* Effect.gen(function* () {
          yield* logInfo("stopping primary backend to apply T3 Code import", {
            sourceStateDir,
            projectCount: state.projectCount,
            threadCount: state.threadCount,
          });
          yield* primaryBackend.stop().pipe(wrapError("stop-backend"));

          yield* fileSystem
            .makeDirectory(backupDir, { recursive: true })
            .pipe(wrapError("prepare-backup"));

          if (hasV2Db) {
            yield* backupSqliteWithSidecars(targetV2DbPath, "statev2.sqlite").pipe(
              wrapError("backup-db"),
            );
            v2DbBackedUp = true;
            yield* fileSystem.rename(stagedV2DbPath, targetV2DbPath).pipe(wrapError("install-db"));
            yield* fileSystem.chmod(targetV2DbPath, 0o600).pipe(Effect.ignore);
          } else if (hasV1Db) {
            yield* backupSqliteWithSidecars(targetV2DbPath, "statev2.sqlite").pipe(
              wrapError("backup-db"),
            );
            v2DbBackedUp = true;
            yield* backupSqliteWithSidecars(targetV1DbPath, "state.sqlite").pipe(
              wrapError("backup-legacy-db"),
            );
            v1DbBackedUp = true;
            yield* fileSystem
              .rename(stagedV1DbPath, targetV1DbPath)
              .pipe(wrapError("install-legacy-db"));
            yield* fileSystem.chmod(targetV1DbPath, 0o600).pipe(Effect.ignore);
          }

          for (const file of stagedFiles) {
            yield* backupExistingPath(file.destination, file.backupName).pipe(
              wrapError(`backup-${path.basename(file.destination)}`),
            );
            yield* fileSystem
              .rename(file.staged, file.destination)
              .pipe(wrapError(`install-${path.basename(file.destination)}`));
          }

          for (const dir of stagedDirs) {
            const destinationExists = yield* fileSystem
              .exists(dir.destination)
              .pipe(Effect.orElseSucceed(() => false));
            if (destinationExists) {
              const mergedDir = path.join(stagingDir, `merged-${dir.name}`);
              yield* copyDirectoryContents(dir.destination, mergedDir).pipe(
                wrapError(`merge-${dir.name}`),
              );
              yield* copyDirectoryContents(dir.staged, mergedDir).pipe(
                wrapError(`merge-${dir.name}`),
              );
              yield* backupExistingPath(dir.destination, `dir-${dir.name}`).pipe(
                wrapError(`backup-${dir.name}`),
              );
              yield* movePath(mergedDir, dir.destination).pipe(wrapError(`install-${dir.name}`));
            } else {
              yield* fileSystem
                .makeDirectory(path.dirname(dir.destination), { recursive: true })
                .pipe(wrapError(`install-${dir.name}`));
              rollbackActions.push(
                fileSystem
                  .remove(dir.destination, { recursive: true, force: true })
                  .pipe(Effect.ignore, Effect.as(true)),
              );
              yield* movePath(dir.staged, dir.destination).pipe(wrapError(`install-${dir.name}`));
            }
          }

          hadClientSettingsFile = yield* backupExistingPath(
            targetClientSettingsPath,
            "client-settings.json",
          ).pipe(wrapError("backup-client-settings"));
          clientSettingsChanged = true;
          yield* clientSettingsService
            .set(nextClientSettings)
            .pipe(wrapError("install-client-settings"));
          if (Option.isSome(snapShot)) {
            yield* snapShot.value.configure(nextClientSettings).pipe(Effect.ignore);
          }
          if (Option.isSome(electronApp)) {
            yield* applyLanguage(nextClientSettings.language).pipe(
              Effect.provideService(ElectronApp.ElectronApp, electronApp.value),
              Effect.ignore,
            );
          }
          yield* localAuth.clearCachedToken;

          backendStarted = true;
          yield* primaryBackend.start.pipe(wrapError("restart-backend"));
          const ready = yield* primaryBackend
            .waitForReady(BACKEND_RESTART_READY_TIMEOUT)
            .pipe(wrapError("restart-backend"));
          if (!ready) {
            return yield* new DesktopLegacyT3ImportError({
              operation: "restart-backend",
              cause: "Primary backend did not become ready after importing T3 Code data.",
            });
          }

          yield* fileSystem
            .writeFileString(
              path.join(environment.stateDir, IMPORTED_MARKER_FILE),
              `${importedAt}\n`,
            )
            .pipe(Effect.ignore);
        }).pipe(
          Effect.onError(() =>
            logWarning("rolling back T3 Code import after failure", { sourceStateDir }).pipe(
              Effect.andThen(rollbackImport),
            ),
          ),
        );

        yield* logInfo("completed T3 Code data import", {
          projectCount: state.projectCount,
          threadCount: state.threadCount,
        });

        return {
          projectCount: state.projectCount,
          threadCount: state.threadCount,
        } satisfies DesktopLegacyT3ImportResult;
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            Effect.all([
              fileSystem.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore),
              preserveBackupDir
                ? Effect.void
                : fileSystem
                    .remove(backupDir, { recursive: true, force: true })
                    .pipe(Effect.ignore),
            ]),
          ),
        ),
      );
    }),
  );

  return DesktopLegacyT3Import.of({
    getState: inspect().pipe(Effect.withSpan("desktop.legacyT3Import.getState")),
    importData: importData.pipe(Effect.withSpan("desktop.legacyT3Import.importData")),
  });
});

export const layer = Layer.effect(DesktopLegacyT3Import, make);
