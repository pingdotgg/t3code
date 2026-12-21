import { type AttentionItem, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const DEFAULT_ATTENTION_LIMIT = 50;
const MAX_ATTENTION_LIMIT = 100;
const MAX_TITLE_CHARS = 180;
const MAX_DETAIL_CHARS = 500;

const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface ListAttentionItemsOptions {
  readonly limit?: number;
}

export class AttentionProjectionError extends Schema.TaggedError<AttentionProjectionError>()(
  "AttentionProjectionError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to project attention items during ${this.operation}.`;
  }
}

export class AttentionProjectionService extends Context.Service<
  AttentionProjectionService,
  {
    readonly listAttentionItems: (
      options?: ListAttentionItemsOptions,
    ) => Effect.Effect<ReadonlyArray<AttentionItem>, AttentionProjectionError>;
  }
>()("t3/attention/AttentionProjectionService") {}

interface RuntimeRequestRow {
  readonly runtime_request_id: string;
  readonly thread_id: string;
  readonly root_thread_id: string;
  readonly node_id: string;
  readonly request_kind: string;
  readonly created_at: string;
  readonly thread_title: string | null;
}

interface McpApprovalRow {
  readonly approval_id: string;
  readonly thread_id: string | null;
  readonly root_thread_id: string | null;
  readonly tool_name: string;
  readonly scope_key: string;
  readonly why: string;
  readonly counter_argument: string;
  readonly created_at: string;
  readonly expires_at: string;
}

interface StretchPausedRow {
  readonly stretch_id: string;
  readonly root_thread_id: string;
  readonly initiator: string;
  readonly paused_at: string;
  readonly pause_reason: string | null;
  readonly pause_token: string | null;
}

interface FailedSubagentRow {
  readonly run_id: string;
  readonly thread_id: string;
  readonly root_thread_id: string;
  readonly thread_title: string;
  readonly created_at: string;
  readonly failure_class: string | null;
  readonly failure_code: string | null;
  readonly failure_message: string | null;
}

interface AutoDisabledScheduleRow {
  readonly task_id: string;
  readonly title: string;
  readonly thread_id: string | null;
  readonly root_thread_id: string | null;
  readonly created_at: string;
  readonly last_run_status: string;
  readonly last_run_error: string;
}

function clampLimit(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_ATTENTION_LIMIT;
  }
  const truncated = Math.trunc(raw);
  if (truncated <= 0) return 0;
  return Math.min(truncated, MAX_ATTENTION_LIMIT);
}

function truncateText(value: string, maxChars: number): string {
  const normalized = value.trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

function attentionPriority(kind: AttentionItem["kind"]): number {
  if (kind === "pending_user_input") return 0;
  if (kind === "pending_mcp_approval") return 1;
  if (kind === "stretch_paused") return 2;
  return 3;
}

function compareAttention(a: AttentionItem, b: AttentionItem): number {
  const priority = attentionPriority(a.kind) - attentionPriority(b.kind);
  if (priority !== 0) return priority;
  const aMs = Date.parse(a.createdAt);
  const bMs = Date.parse(b.createdAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  const lexical = b.createdAt.localeCompare(a.createdAt);
  if (lexical !== 0) return lexical;
  return a.id.localeCompare(b.id);
}

function formatFailedSubagentDetail(row: FailedSubagentRow): string {
  const tags: Array<string> = [];
  if (row.failure_class !== null && row.failure_class.trim().length > 0) {
    tags.push(row.failure_class.trim());
  }
  if (row.failure_code !== null && row.failure_code.trim().length > 0) {
    tags.push(row.failure_code.trim());
  }
  const prefix = tags.length > 0 ? `[${tags.join("/")}] ` : "";
  const message =
    row.failure_message !== null && row.failure_message.trim().length > 0
      ? row.failure_message.trim()
      : "Subagent run failed.";
  return truncateText(`${prefix}${message}`, MAX_DETAIL_CHARS);
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const listAttentionItems = Effect.fn("AttentionProjectionService.listAttentionItems")(function* (
    options?: ListAttentionItemsOptions,
  ) {
    const limit = clampLimit(options?.limit);
    if (limit === 0) return [] as ReadonlyArray<AttentionItem>;

    const pendingRequests = yield* sql<RuntimeRequestRow>`
        SELECT
          rr.runtime_request_id AS runtime_request_id,
          rr.thread_id AS thread_id,
          COALESCE(
            CASE
              WHEN t.payload_json IS NOT NULL AND json_valid(t.payload_json)
                THEN json_extract(t.payload_json, '$.lineage.rootThreadId')
              ELSE NULL
            END,
            rr.thread_id
          ) AS root_thread_id,
          rr.node_id AS node_id,
          rr.kind AS request_kind,
          rr.created_at AS created_at,
          t.title AS thread_title
        FROM orchestration_v2_projection_runtime_requests AS rr
        LEFT JOIN orchestration_v2_projection_threads AS t
          ON t.thread_id = rr.thread_id
        WHERE rr.status = 'pending'
          AND (t.thread_id IS NULL OR (t.archived_at IS NULL AND t.deleted_at IS NULL))
        ORDER BY rr.created_at DESC, rr.runtime_request_id ASC
        LIMIT ${limit}
      `.pipe(
      Effect.mapError(
        (cause) =>
          new AttentionProjectionError({
            operation: "listPendingRuntimeRequests",
            cause,
          }),
      ),
    );

    const now = DateTime.formatIso(yield* DateTime.now);
    const pendingApprovals = yield* sql<McpApprovalRow>`
        SELECT
          a.approval_id AS approval_id,
          a.thread_id AS thread_id,
          CASE
            WHEN a.thread_id IS NULL THEN NULL
            ELSE COALESCE(
              CASE
                WHEN t.payload_json IS NOT NULL AND json_valid(t.payload_json)
                  THEN json_extract(t.payload_json, '$.lineage.rootThreadId')
                ELSE NULL
              END,
              a.thread_id
            )
          END AS root_thread_id,
          a.tool_name AS tool_name,
          a.scope_key AS scope_key,
          a.why AS why,
          a.counter_argument AS counter_argument,
          a.created_at AS created_at,
          a.expires_at AS expires_at
        FROM mcp_approvals AS a
        LEFT JOIN orchestration_v2_projection_threads AS t
          ON t.thread_id = a.thread_id
        WHERE a.status = 'pending'
          AND a.expires_at > ${now}
        ORDER BY a.created_at DESC, a.approval_id ASC
        LIMIT ${limit}
      `.pipe(
      Effect.mapError(
        (cause) =>
          new AttentionProjectionError({
            operation: "listPendingMcpApprovals",
            cause,
          }),
      ),
    );

    const pausedStretches = yield* sql<StretchPausedRow>`
        SELECT
          stretch_id AS stretch_id,
          root_thread_id AS root_thread_id,
          initiator AS initiator,
          paused_at AS paused_at,
          pause_reason AS pause_reason,
          pause_token AS pause_token
        FROM orchestration_v2_stretch_budgets
        WHERE paused_at IS NOT NULL
          AND pause_token IS NOT NULL
        ORDER BY paused_at DESC, stretch_id ASC
        LIMIT ${limit}
      `.pipe(
      Effect.mapError(
        (cause) =>
          new AttentionProjectionError({
            operation: "listPausedStretchBudgets",
            cause,
          }),
      ),
    );

    // Query SQLite directly so idle/finished leaf subagents dropped from ShellStream still surface.
    const failedSubagents = yield* sql<FailedSubagentRow>`
        SELECT
          r.run_id AS run_id,
          t.thread_id AS thread_id,
          COALESCE(
            json_extract(t.payload_json, '$.lineage.rootThreadId'),
            json_extract(t.payload_json, '$.lineage.parentThreadId'),
            t.thread_id
          ) AS root_thread_id,
          t.title AS thread_title,
          COALESCE(r.completed_at, r.requested_at) AS created_at,
          CASE
            WHEN err.payload_json IS NOT NULL AND json_valid(err.payload_json)
              THEN json_extract(err.payload_json, '$.failure.class')
            ELSE NULL
          END AS failure_class,
          CASE
            WHEN err.payload_json IS NOT NULL AND json_valid(err.payload_json)
              THEN json_extract(err.payload_json, '$.failure.code')
            ELSE NULL
          END AS failure_code,
          CASE
            WHEN err.payload_json IS NOT NULL AND json_valid(err.payload_json)
              THEN json_extract(err.payload_json, '$.failure.message')
            ELSE NULL
          END AS failure_message
        FROM orchestration_v2_projection_threads AS t
        INNER JOIN orchestration_v2_projection_runs AS r
          ON r.run_id = (
            SELECT latest.run_id
            FROM orchestration_v2_projection_runs AS latest
            WHERE latest.thread_id = t.thread_id
            ORDER BY latest.ordinal DESC, latest.run_id DESC
            LIMIT 1
          )
        LEFT JOIN orchestration_v2_projection_turn_items AS err
          ON err.turn_item_id = (
            SELECT item.turn_item_id
            FROM orchestration_v2_projection_turn_items AS item
            WHERE item.thread_id = t.thread_id
              AND item.run_id = r.run_id
              AND item.type = 'error'
            ORDER BY item.ordinal DESC, item.updated_at DESC, item.turn_item_id DESC
            LIMIT 1
          )
        WHERE t.archived_at IS NULL
          AND t.deleted_at IS NULL
          AND json_valid(t.payload_json)
          AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          AND r.status = 'failed'
        ORDER BY COALESCE(r.completed_at, r.requested_at) DESC, r.run_id ASC
        LIMIT ${limit}
      `.pipe(
      Effect.mapError(
        (cause) =>
          new AttentionProjectionError({
            operation: "listFailedSubagents",
            cause,
          }),
      ),
    );

    const autoDisabledSchedules = yield* sql<AutoDisabledScheduleRow>`
        SELECT
          st.task_id AS task_id,
          st.title AS title,
          st.thread_id AS thread_id,
          CASE
            WHEN st.thread_id IS NULL THEN NULL
            ELSE COALESCE(
              CASE
                WHEN t.payload_json IS NOT NULL AND json_valid(t.payload_json)
                  THEN json_extract(t.payload_json, '$.lineage.rootThreadId')
                ELSE NULL
              END,
              st.thread_id
            )
          END AS root_thread_id,
          COALESCE(st.last_run_at, st.updated_at) AS created_at,
          st.last_run_status AS last_run_status,
          st.last_run_error AS last_run_error
        FROM scheduled_tasks AS st
        LEFT JOIN orchestration_v2_projection_threads AS t
          ON t.thread_id = st.thread_id
        WHERE st.enabled = 0
          AND st.last_run_error IS NOT NULL
          AND st.last_run_error LIKE '[auto-disabled]%'
        ORDER BY COALESCE(st.last_run_at, st.updated_at) DESC, st.task_id ASC
        LIMIT ${limit}
      `.pipe(
      Effect.mapError(
        (cause) =>
          new AttentionProjectionError({
            operation: "listAutoDisabledSchedules",
            cause,
          }),
      ),
    );

    const items: Array<AttentionItem> = [];

    for (const row of pendingRequests) {
      const title =
        row.thread_title !== null && row.thread_title.trim().length > 0
          ? `Input needed: ${row.thread_title.trim()}`
          : `Pending ${row.request_kind} request`;
      items.push({
        id: `runtime-request:${row.runtime_request_id}`,
        kind: "pending_user_input",
        threadId: ThreadId.make(row.thread_id),
        rootThreadId: ThreadId.make(row.root_thread_id),
        title: truncateText(title, MAX_TITLE_CHARS),
        detail: truncateText(
          `Runtime request (${row.request_kind}) awaiting response.`,
          MAX_DETAIL_CHARS,
        ),
        severity: "warn",
        createdAt: row.created_at,
        actionPayloadJson: encodeJsonUnknown({
          runtimeRequestId: row.runtime_request_id,
          nodeId: row.node_id,
          requestKind: row.request_kind,
        }),
      });
    }

    for (const row of pendingApprovals) {
      items.push({
        id: `mcp-approval:${row.approval_id}`,
        kind: "pending_mcp_approval",
        threadId: row.thread_id === null ? null : ThreadId.make(row.thread_id),
        rootThreadId: row.root_thread_id === null ? null : ThreadId.make(row.root_thread_id),
        title: truncateText(`MCP approval: ${row.tool_name}`, MAX_TITLE_CHARS),
        detail: truncateText(`${row.why}. Risk: ${row.counter_argument}`, MAX_DETAIL_CHARS),
        severity: "warn",
        createdAt: row.created_at,
        actionPayloadJson: encodeJsonUnknown({
          approvalId: row.approval_id,
          toolName: row.tool_name,
          scopeKey: row.scope_key,
          expiresAt: row.expires_at,
        }),
      });
    }

    for (const row of pausedStretches) {
      items.push({
        id: `stretch-paused:${row.stretch_id}`,
        kind: "stretch_paused",
        threadId: ThreadId.make(row.root_thread_id),
        rootThreadId: ThreadId.make(row.root_thread_id),
        title: truncateText(`Stretch paused (${row.initiator})`, MAX_TITLE_CHARS),
        detail: truncateText(
          row.pause_reason ?? "Stretch budget paused pending continuation.",
          MAX_DETAIL_CHARS,
        ),
        severity: "warn",
        createdAt: row.paused_at,
        actionPayloadJson: encodeJsonUnknown({
          stretchId: row.stretch_id,
          pauseToken: row.pause_token,
          pauseReason: row.pause_reason,
        }),
      });
    }

    for (const row of failedSubagents) {
      const label = row.thread_title.trim().length > 0 ? row.thread_title.trim() : row.thread_id;
      items.push({
        id: `failed-subagent:${row.run_id}`,
        kind: "failed_subagent",
        threadId: ThreadId.make(row.thread_id),
        rootThreadId: ThreadId.make(row.root_thread_id),
        title: truncateText(`Subagent failed: ${label}`, MAX_TITLE_CHARS),
        detail: formatFailedSubagentDetail(row),
        severity: "danger",
        createdAt: row.created_at,
        actionPayloadJson: encodeJsonUnknown({
          runId: row.run_id,
          threadId: row.thread_id,
          failureClass: row.failure_class,
          failureCode: row.failure_code,
        }),
      });
    }

    for (const row of autoDisabledSchedules) {
      items.push({
        id: `schedule-auto-disabled:${row.task_id}`,
        kind: "schedule_auto_disabled",
        threadId: row.thread_id === null ? null : ThreadId.make(row.thread_id),
        rootThreadId: row.root_thread_id === null ? null : ThreadId.make(row.root_thread_id),
        title: truncateText(`Schedule disabled: ${row.title}`, MAX_TITLE_CHARS),
        detail: truncateText(row.last_run_error, MAX_DETAIL_CHARS),
        severity: "danger",
        createdAt: row.created_at,
        actionPayloadJson: encodeJsonUnknown({
          taskId: row.task_id,
          lastRunStatus: row.last_run_status,
        }),
      });
    }

    items.sort(compareAttention);
    return items.slice(0, limit);
  });

  return AttentionProjectionService.of({ listAttentionItems });
});

export const layer = Layer.effect(AttentionProjectionService, make);
