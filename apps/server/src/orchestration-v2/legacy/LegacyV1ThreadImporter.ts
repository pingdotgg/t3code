import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../../sourceControl/threadPullRequests.ts";
import {
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  OrchestrationV2AppThreadJson,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../EventSink.ts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- one existence check per imported Pi session file
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- one existence check per imported Pi session file
import * as NodePath from "node:path";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { derive } from "@t3tools/provider-core/server/IdAllocator";

const IMPORT_EVENT_PREFIX = "migration:v1";
const TRANSCRIPT_MESSAGE_BATCH_SIZE = 50;

interface LegacyThreadRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly title: string;
  readonly model_selection_json: string | null;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly branch: string | null;
  readonly worktree_path: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly archived_at: string | null;
  readonly settled_override: string | null;
  readonly settled_at: string | null;
  readonly unsettled_at: string | null;
  readonly snoozed_until: string | null;
  readonly snoozed_at: string | null;
  readonly pinned_at: string | null;
  readonly auto_settle_disabled_at: string | null;
  readonly pin_order_key: string | null;
  readonly pull_requests_json: string;
  readonly linked_pull_request_json: string | null;
  readonly branch_pull_request_json: string | null;
  readonly active_order_key: string | null;
  readonly deleted_at: string | null;
  /** Cue V1 columns; NULL on upstream V1 databases. */
  readonly sidebar_visible?: number | null;
  readonly linked_project_ids_json?: string | null;
  readonly project_links_pinned?: number | null;
  /** The V1 provider runtime's resume cursor, when it ran on the thread's current provider. */
  readonly resume_cursor_json?: string | null;
}

interface LegacyRepairRow extends LegacyThreadRow {
  readonly payload_json: string;
  readonly projection_updated_at: string;
}

interface LegacyMessageRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly attachments_json: string | null;
  readonly context_json?: string | null;
  readonly is_streaming: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly ordinal: number;
}

type MessageCursor = Pick<LegacyMessageRow, "created_at" | "message_id">;
type TranscriptRow =
  | (MessageCursor & { readonly imported: 1 })
  | (Omit<LegacyMessageRow, "ordinal"> & { readonly imported: 0 });

interface LegacyImportRow {
  readonly thread_id: string;
  readonly transcript_imported_at: string | null;
}

export interface LegacyV1ImportSummary {
  readonly importedThreadCount: number;
  readonly importedMessageCount: number;
}

export class LegacyV1ThreadImportError extends Schema.TaggedError<LegacyV1ThreadImportError>()(
  "LegacyV1ThreadImportError",
  {
    operation: Schema.String,
    threadId: Schema.optional(ThreadId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.threadId === undefined
      ? `Failed to ${this.operation} legacy v1 threads.`
      : `Failed to ${this.operation} legacy v1 thread ${this.threadId}.`;
  }
}

export interface LegacyV1ThreadImporterShape {
  readonly pendingThreadCount: Effect.Effect<number, LegacyV1ThreadImportError>;
  readonly reconcileShells: Effect.Effect<LegacyV1ImportSummary, LegacyV1ThreadImportError>;
  readonly ensureTranscript: (
    threadId: ThreadId,
  ) => Effect.Effect<LegacyV1ImportSummary, LegacyV1ThreadImportError>;
  readonly importPendingTranscripts: Effect.Effect<LegacyV1ImportSummary, never>;
}

export class LegacyV1ThreadImporter extends Context.Service<
  LegacyV1ThreadImporter,
  LegacyV1ThreadImporterShape
>()("t3/orchestration-v2/legacy/LegacyV1ThreadImporter") {}

const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection);
const decodeAttachments = Schema.decodeUnknownOption(Schema.Array(ChatAttachment));
const decodePullRequests = Schema.decodeUnknownOption(Schema.Array(ThreadPullRequestLink));
const decodeLinkedPullRequest = Schema.decodeUnknownOption(ThreadLinkedPullRequest);
const decodeStoredThread = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeMessageContext = Schema.decodeUnknownOption(OrchestrationMessageContext);

function parseJson(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function modelSelectionFor(row: LegacyThreadRow) {
  const decoded =
    row.model_selection_json === null
      ? Option.none()
      : decodeModelSelection(parseJson(row.model_selection_json));
  return Option.getOrElse(decoded, () => ({
    instanceId: ProviderInstanceId.make("codex"),
    model: DEFAULT_MODEL,
  }));
}

function attachmentsFor(row: LegacyMessageRow) {
  if (row.attachments_json === null) return [];
  return Option.getOrElse(decodeAttachments(parseJson(row.attachments_json)), () => []);
}

function contextFor(row: LegacyMessageRow) {
  if (!row.context_json) return undefined;
  return Option.getOrUndefined(decodeMessageContext(parseJson(row.context_json)));
}

function linkedPullRequestFor(row: LegacyThreadRow) {
  if (row.linked_pull_request_json === null) return null;
  return Option.getOrNull(decodeLinkedPullRequest(parseJson(row.linked_pull_request_json)));
}

function branchPullRequestFor(row: LegacyThreadRow) {
  if (row.branch_pull_request_json === null) return null;
  return Option.getOrNull(decodeLinkedPullRequest(parseJson(row.branch_pull_request_json)));
}

function runtimeModeFor(value: string): OrchestrationV2AppThread["runtimeMode"] {
  return value === "approval-required" ||
    value === "auto-accept-edits" ||
    value === "auto" ||
    value === "full-access"
    ? value
    : "full-access";
}

function interactionModeFor(value: string): OrchestrationV2AppThread["interactionMode"] {
  return value === "plan" ? "plan" : "default";
}

function settledOverrideFor(value: string | null): OrchestrationV2AppThread["settledOverride"] {
  return value === "settled" || value === "active" ? value : null;
}

// V1 rows can hold unparseable timestamps; fall back to another time rather than fail the import.
function dateTimeOr(value: string | null, fallback: DateTime.Utc): DateTime.Utc {
  return value === null ? fallback : Option.getOrElse(DateTime.make(value), () => fallback);
}

// A malformed marker stays set so archived or deleted threads keep that state.
function nullableDateTime(value: string | null, fallback: DateTime.Utc): DateTime.Utc | null {
  return value === null ? null : dateTimeOr(value, fallback);
}

function linkedProjectIdsFor(row: LegacyThreadRow): ReadonlyArray<ProjectId> {
  const parsed = row.linked_project_ids_json ? parseJson(row.linked_project_ids_json) : undefined;
  if (!Array.isArray(parsed)) return [];
  const ids = parsed.filter(
    (id): id is string => typeof id === "string" && id.trim() !== "" && id !== row.project_id,
  );
  return Array.from(new Set(ids), (id) => ProjectId.make(id));
}

const PI_DRIVER = ProviderDriverKind.make("pi");

/**
 * The Pi session file a V1 thread can resume natively. Pi-based providers
 * (Cue V1 `pi` and `up`) recorded `resumeCursor.sessionFile`, and the
 * v2 Pi adapter resumes by that path. A missing file would fail the resume, so
 * such threads keep upstream's transcript handoff instead.
 */
function legacyPiSessionFileFor(row: LegacyThreadRow): string | null {
  const cursor = row.resume_cursor_json ? parseJson(row.resume_cursor_json) : undefined;
  if (typeof cursor !== "object" || cursor === null || !("sessionFile" in cursor)) return null;
  const sessionFile = cursor.sessionFile;
  if (typeof sessionFile !== "string" || !NodePath.isAbsolute(sessionFile)) return null;
  return NodeFS.existsSync(sessionFile) ? sessionFile : null;
}

function importedPiProviderThread(
  thread: OrchestrationV2AppThread,
  sessionFile: string,
): OrchestrationV2ProviderThread {
  return {
    id: derive.providerThread({ driver: PI_DRIVER, nativeThreadId: sessionFile }),
    driver: PI_DRIVER,
    providerInstanceId: thread.providerInstanceId,
    providerSessionId: null,
    appThreadId: thread.id,
    ownerNodeId: null,
    nativeThreadRef: { driver: PI_DRIVER, nativeId: sessionFile, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  };
}

function importedThread(row: LegacyThreadRow, importedAt: DateTime.Utc): OrchestrationV2AppThread {
  const createdAt = dateTimeOr(row.created_at, dateTimeOr(row.updated_at, importedAt));
  const updatedAt = dateTimeOr(row.updated_at, createdAt);
  const threadId = ThreadId.make(row.thread_id);
  const modelSelection = modelSelectionFor(row);
  const branch = row.branch?.trim() || null;
  const worktreePath = row.worktree_path?.trim() || null;
  const pullRequests = Option.getOrElse(
    decodePullRequests(parseJson(row.pull_requests_json)),
    () => [],
  );
  const linkedPullRequest = linkedPullRequestFor(row);
  const legacyLink = threadPullRequestsOf({ linkedPullRequest })[0];
  const importedPullRequests =
    legacyLink !== undefined &&
    !pullRequests.some((link) => threadPullRequestKeysEqual(link, legacyLink))
      ? [...pullRequests, legacyLink]
      : pullRequests;
  const linkedProjectIds = linkedProjectIdsFor(row);
  return {
    createdBy: "system",
    creationSource: "server",
    id: threadId,
    projectId: ProjectId.make(row.project_id),
    title: row.title.trim() === "" ? "Untitled thread" : row.title,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: runtimeModeFor(row.runtime_mode),
    interactionMode: interactionModeFor(row.interaction_mode),
    branch,
    worktreePath,
    linkedPullRequest,
    pullRequests: importedPullRequests,
    branchPullRequest: branchPullRequestFor(row),
    activeOrderKey: row.active_order_key?.trim() || null,
    activeProviderThreadId: null,
    historyOrigin: "v1_import",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt,
    updatedAt,
    archivedAt: nullableDateTime(row.archived_at, updatedAt),
    settledOverride: settledOverrideFor(row.settled_override),
    settledAt: nullableDateTime(row.settled_at, updatedAt),
    unsettledAt: nullableDateTime(row.unsettled_at, updatedAt),
    snoozedUntil: nullableDateTime(row.snoozed_until, updatedAt),
    snoozedAt: nullableDateTime(row.snoozed_at, updatedAt),
    pinnedAt: nullableDateTime(row.pinned_at, updatedAt),
    autoSettleDisabledAt: nullableDateTime(row.auto_settle_disabled_at, updatedAt),
    pinOrderKey: row.pin_order_key?.trim() || null,
    lastVisitedAt: null,
    deletedAt: nullableDateTime(row.deleted_at, updatedAt),
    // Cue V1: task-run threads hidden from lists, and linked projects.
    ...(row.sidebar_visible === 0 ? { sidebarHidden: true } : {}),
    ...(linkedProjectIds.length > 0 ? { linkedProjectIds } : {}),
    ...(row.project_links_pinned === 1 ? { projectLinksPinned: true } : {}),
  };
}

function messageEvents(
  row: LegacyMessageRow,
  importedAt: DateTime.Utc,
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const threadId = ThreadId.make(row.thread_id);
  const messageId = MessageId.make(row.message_id);
  const createdAt = dateTimeOr(row.created_at, dateTimeOr(row.updated_at, importedAt));
  const updatedAt = dateTimeOr(row.updated_at, createdAt);
  const attachments = attachmentsFor(row);
  const context = contextFor(row);
  const message: OrchestrationV2ConversationMessage = {
    createdBy: row.role === "user" ? "user" : "agent",
    creationSource: "server",
    id: messageId,
    threadId,
    runId: null,
    nodeId: null,
    role: row.role,
    text: row.text,
    ...(context !== undefined ? { context } : {}),
    attachments,
    streaming: false,
    createdAt,
    updatedAt,
  };
  const baseTurnItem = {
    id: TurnItemId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${row.message_id}`),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: row.ordinal,
    status: row.is_streaming === 1 ? ("interrupted" as const) : ("completed" as const),
    title: null,
    startedAt: createdAt,
    completedAt: updatedAt,
    updatedAt,
  };
  const turnItem: OrchestrationV2TurnItem =
    row.role === "user"
      ? {
          ...baseTurnItem,
          createdBy: "user",
          creationSource: "server",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: row.text,
          ...(context !== undefined ? { context } : {}),
          attachments,
        }
      : {
          ...baseTurnItem,
          type: "assistant_message",
          messageId,
          text: row.text,
          ...(context !== undefined ? { context } : {}),
          streaming: false,
        };
  return [
    {
      id: EventId.make(`${IMPORT_EVENT_PREFIX}:message:${row.message_id}`),
      type: "message.updated",
      threadId,
      occurredAt: updatedAt,
      payload: message,
    },
    {
      id: EventId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${row.message_id}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: updatedAt,
      payload: turnItem,
    },
  ];
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  const transcriptImports = yield* KeyedLock.make<ThreadId>();

  // The sink commits the message and turn item together. A reservation can survive a
  // failed batch, and pruning can remove the message event before we mark the import.
  const listMessageBatch = (threadId: ThreadId, after: MessageCursor | undefined) =>
    sql<TranscriptRow>`
      SELECT
        message.message_id,
        message.thread_id,
        message.role,
        CASE WHEN item.turn_item_id IS NULL THEN message.text END AS text,
        CASE WHEN item.turn_item_id IS NULL THEN message.attachments_json END AS attachments_json,
        CASE WHEN item.turn_item_id IS NULL THEN message.context_json END AS context_json,
        message.is_streaming,
        message.created_at,
        message.updated_at,
        item.turn_item_id IS NOT NULL AS imported
      FROM projection_thread_messages AS message
      LEFT JOIN orchestration_v2_projection_turn_items AS item
        ON item.turn_item_id = ${`${IMPORT_EVENT_PREFIX}:turn-item:`} || message.message_id
       AND item.thread_id = message.thread_id
      WHERE message.thread_id = ${threadId}
        AND message.role IN ('user', 'assistant')
        ${
          after === undefined
            ? sql``
            : sql`AND (message.created_at, message.message_id) > (${after.created_at}, ${after.message_id})`
        }
      ORDER BY message.created_at, message.message_id
      LIMIT ${TRANSCRIPT_MESSAGE_BATCH_SIZE}
    `.pipe(NodeSqliteClient.readOnly);

  const listShellMessages = Effect.fn("LegacyV1ThreadImporter.listShellMessages")(function* (
    threadId: ThreadId,
  ) {
    const latest = yield* sql<LegacyMessageRow>`
        SELECT
          message.message_id,
          message.thread_id,
          message.role,
          message.text,
          message.attachments_json,
          message.context_json,
          message.is_streaming,
          message.created_at,
          message.updated_at,
          (
            SELECT COUNT(*)
            FROM projection_thread_messages AS earlier
            WHERE earlier.thread_id = message.thread_id
              AND earlier.role IN ('user', 'assistant')
              AND (
                earlier.created_at < message.created_at
                OR (
                  earlier.created_at = message.created_at
                  AND earlier.message_id <= message.message_id
                )
              )
          ) AS ordinal
        FROM projection_thread_messages AS message
        WHERE message.thread_id = ${threadId}
          AND message.role IN ('user', 'assistant')
        ORDER BY message.created_at DESC, message.message_id DESC
        LIMIT 1
      `.pipe(NodeSqliteClient.readOnly);
    const latestUser = yield* sql<LegacyMessageRow>`
        SELECT
          message.message_id,
          message.thread_id,
          message.role,
          message.text,
          message.attachments_json,
          message.context_json,
          message.is_streaming,
          message.created_at,
          message.updated_at,
          (
            SELECT COUNT(*)
            FROM projection_thread_messages AS earlier
            WHERE earlier.thread_id = message.thread_id
              AND earlier.role IN ('user', 'assistant')
              AND (
                earlier.created_at < message.created_at
                OR (
                  earlier.created_at = message.created_at
                  AND earlier.message_id <= message.message_id
                )
              )
          ) AS ordinal
        FROM projection_thread_messages AS message
        WHERE message.thread_id = ${threadId}
          AND message.role = 'user'
        ORDER BY message.created_at DESC, message.message_id DESC
        LIMIT 1
      `.pipe(NodeSqliteClient.readOnly);
    return [latestUser[0], latest[0]].filter(
      (message, index, selected): message is LegacyMessageRow =>
        message !== undefined &&
        selected.findIndex((candidate) => candidate?.message_id === message.message_id) === index,
    );
  });

  // Cue V1 added these thread columns; upstream V1 databases lack them.
  const cueV1Columns = Effect.gen(function* () {
    const columns = new Set(
      (yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('projection_threads')
      `).map((column) => column.name),
    );
    const column = (name: string) => sql.literal(columns.has(name) ? `thread.${name}` : "NULL");
    return sql`
      ${column("sidebar_visible")} AS sidebar_visible,
      ${column("linked_project_ids_json")} AS linked_project_ids_json,
      ${column("project_links_pinned")} AS project_links_pinned
    `;
  });

  const reconcileShellsBase = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const repairRows = yield* sql<LegacyRepairRow>`
      SELECT
        thread.thread_id,
        thread.project_id,
        thread.title,
        thread.model_selection_json,
        thread.runtime_mode,
        thread.interaction_mode,
        thread.branch,
        thread.worktree_path,
        thread.created_at,
        thread.updated_at,
        thread.archived_at,
        thread.settled_override,
        thread.settled_at,
        thread.unsettled_at,
        thread.snoozed_until,
        thread.snoozed_at,
        thread.pinned_at,
        thread.auto_settle_disabled_at,
        thread.pin_order_key,
        (SELECT json_group_array(json_object('host', pr.host, 'repository', pr.repository, 'number', pr.number, 'url', pr.url, 'source', pr.source, 'linkedAt', pr.linked_at, 'snapshot', json(pr.snapshot_json), 'stack', json(pr.stack_json))) FROM projection_thread_pull_requests pr WHERE pr.thread_id = thread.thread_id) AS pull_requests_json,
        thread.linked_pull_request_json,
        thread.branch_pull_request_json,
        thread.active_order_key,
        thread.deleted_at,
        projection.payload_json,
        projection.updated_at AS projection_updated_at
      -- Read markers in import order to keep V2 lookups near each other. CROSS JOIN
      -- checks only imported shells and reads V1 metadata only for repairs.
      FROM orchestration_v2_legacy_imports AS legacy_import NOT INDEXED
      CROSS JOIN orchestration_v2_projection_threads AS projection
        ON projection.thread_id = legacy_import.thread_id
      CROSS JOIN projection_threads AS thread
        ON thread.thread_id = legacy_import.thread_id
      WHERE json_type(projection.payload_json, '$.pinnedAt') IS NULL
         OR json_type(projection.payload_json, '$.pinOrderKey') IS NULL
         OR json_type(projection.payload_json, '$.snoozedUntil') IS NULL
         OR json_type(projection.payload_json, '$.snoozedAt') IS NULL
         OR json_type(projection.payload_json, '$.unsettledAt') IS NULL
         OR json_type(projection.payload_json, '$.linkedPullRequest') IS NULL
         OR json_type(projection.payload_json, '$.pullRequests') IS NULL
         OR json_type(projection.payload_json, '$.branchPullRequest') IS NULL
         OR json_type(projection.payload_json, '$.activeOrderKey') IS NULL
      ORDER BY thread.created_at ASC, thread.thread_id ASC
    `.pipe(NodeSqliteClient.readOnly);
    let repairedThreadCount = 0;
    for (const row of repairRows) {
      const decoded = decodeStoredThread(row.payload_json);
      if (Option.isNone(decoded)) continue;
      const current = decoded.value;
      const legacy = importedThread(row, now);
      const legacyPullRequests = legacy.pullRequests ?? [];
      const repaired: OrchestrationV2AppThread = {
        ...current,
        updatedAt: Option.getOrElse(
          DateTime.make(row.projection_updated_at),
          () => current.updatedAt,
        ),
        pinnedAt: current.pinnedAt === undefined ? legacy.pinnedAt : current.pinnedAt,
        autoSettleDisabledAt:
          current.autoSettleDisabledAt === undefined
            ? legacy.autoSettleDisabledAt
            : current.autoSettleDisabledAt,
        pinOrderKey: current.pinOrderKey === undefined ? legacy.pinOrderKey : current.pinOrderKey,
        snoozedUntil:
          current.snoozedUntil === undefined ? legacy.snoozedUntil : current.snoozedUntil,
        snoozedAt: current.snoozedAt === undefined ? legacy.snoozedAt : current.snoozedAt,
        unsettledAt: current.unsettledAt === undefined ? legacy.unsettledAt : current.unsettledAt,
        linkedPullRequest:
          current.linkedPullRequest === undefined
            ? legacy.linkedPullRequest
            : current.linkedPullRequest,
        pullRequests:
          current.pullRequests === undefined
            ? current.linkedPullRequest === null
              ? []
              : legacyPullRequests.length > 0
                ? legacyPullRequests
                : threadPullRequestsOf({
                    linkedPullRequest:
                      current.linkedPullRequest === undefined
                        ? legacy.linkedPullRequest
                        : current.linkedPullRequest,
                  })
            : current.pullRequests,
        branchPullRequest:
          current.branchPullRequest === undefined
            ? legacy.branchPullRequest
            : current.branchPullRequest,
        activeOrderKey:
          current.activeOrderKey === undefined ? legacy.activeOrderKey : current.activeOrderKey,
      };
      // Later schema additions can require another repair for the same thread.
      const repairId = yield* randomUuidV4;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(
              `${IMPORT_EVENT_PREFIX}:thread:${row.thread_id}:metadata-repair:${repairId}`,
            ),
            type: "thread.metadata-updated",
            threadId: repaired.id,
            providerInstanceId: repaired.providerInstanceId,
            occurredAt: now,
            payload: repaired,
          },
        ],
      });
      repairedThreadCount += 1;
    }
    const rows = yield* sql<LegacyThreadRow>`
      SELECT
        thread.thread_id,
        thread.project_id,
        thread.title,
        thread.model_selection_json,
        thread.runtime_mode,
        thread.interaction_mode,
        thread.branch,
        thread.worktree_path,
        thread.created_at,
        thread.updated_at,
        thread.archived_at,
        thread.settled_override,
        thread.settled_at,
        thread.unsettled_at,
        thread.snoozed_until,
        thread.snoozed_at,
        thread.pinned_at,
        thread.auto_settle_disabled_at,
        thread.pin_order_key,
        (SELECT json_group_array(json_object('host', pr.host, 'repository', pr.repository, 'number', pr.number, 'url', pr.url, 'source', pr.source, 'linkedAt', pr.linked_at, 'snapshot', json(pr.snapshot_json), 'stack', json(pr.stack_json))) FROM projection_thread_pull_requests pr WHERE pr.thread_id = thread.thread_id) AS pull_requests_json,
        thread.linked_pull_request_json,
        thread.branch_pull_request_json,
        thread.active_order_key,
        thread.deleted_at,
        ${yield* cueV1Columns},
        (
          SELECT runtime.resume_cursor_json
          FROM provider_session_runtime AS runtime
          WHERE runtime.thread_id = thread.thread_id
            AND json_valid(thread.model_selection_json)
            AND runtime.provider_instance_id =
              json_extract(thread.model_selection_json, '$.instanceId')
        ) AS resume_cursor_json
      FROM projection_threads AS thread
      WHERE NOT EXISTS (
        SELECT 1
        FROM orchestration_events AS event INDEXED BY orchestration_events_v2_created_threads_idx
        WHERE event.application_event_version = 2
          AND event.aggregate_kind = 'thread'
          AND event.stream_id = thread.thread_id
          AND event.event_type = 'thread.created'
      )
      ORDER BY thread.created_at ASC, thread.thread_id ASC
    `.pipe(NodeSqliteClient.readOnly);
    let importedThreadCount = repairedThreadCount;
    let importedMessageCount = 0;
    for (const row of rows) {
      const sessionFile = legacyPiSessionFileFor(row);
      const legacyThread = importedThread(row, now);
      const providerThread =
        sessionFile === null ? null : importedPiProviderThread(legacyThread, sessionFile);
      const thread: OrchestrationV2AppThread =
        providerThread === null
          ? legacyThread
          : { ...legacyThread, activeProviderThreadId: providerThread.id };
      const previews = yield* listShellMessages(thread.id);
      const events: Array<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${row.thread_id}:created`),
          type: "thread.created",
          threadId: thread.id,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: thread.createdAt,
          payload: thread,
        },
        ...previews.flatMap((message) => messageEvents(message, now)),
        ...(providerThread === null
          ? []
          : [
              {
                id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${row.thread_id}:provider-thread`),
                type: "provider-thread.updated" as const,
                threadId: thread.id,
                driver: providerThread.driver,
                providerInstanceId: thread.providerInstanceId,
                occurredAt: thread.updatedAt,
                payload: providerThread,
              },
            ]),
        {
          id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${row.thread_id}:shell`),
          type: "thread.metadata-updated",
          threadId: thread.id,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: thread.updatedAt,
          payload: thread,
        },
      ];
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* Effect.forEach(
            previews,
            (message) =>
              sql`
                INSERT INTO orchestration_v2_turn_item_positions (
                  thread_id,
                  turn_item_id,
                  ordinal
                )
                VALUES (
                  ${thread.id},
                  ${TurnItemId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${message.message_id}`)},
                  ${message.ordinal}
                )
                ON CONFLICT(thread_id, turn_item_id) DO NOTHING
              `,
            { discard: true },
          );
          yield* eventSink.write({ events });
          yield* sql`
            INSERT INTO orchestration_v2_legacy_imports (
              thread_id,
              source_updated_at,
              shell_imported_at,
              transcript_imported_at,
              imported_message_count,
              last_error
            )
            VALUES (
              ${thread.id},
              ${row.updated_at},
              ${DateTime.formatIso(now)},
              NULL,
              ${previews.length},
              NULL
            )
            ON CONFLICT(thread_id) DO NOTHING
          `;
        }),
      );
      importedThreadCount += 1;
      importedMessageCount += previews.length;
    }
    return { importedThreadCount, importedMessageCount };
  });

  const reconcileShells = reconcileShellsBase.pipe(
    Effect.mapError((cause) => new LegacyV1ThreadImportError({ operation: "import", cause })),
  );

  const pendingThreadCount = sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM (
      SELECT thread.thread_id
      FROM projection_threads AS thread
      WHERE NOT EXISTS (
        SELECT 1
        FROM orchestration_events AS event INDEXED BY orchestration_events_v2_created_threads_idx
        WHERE event.application_event_version = 2
          AND event.aggregate_kind = 'thread'
          AND event.stream_id = thread.thread_id
          AND event.event_type = 'thread.created'
      )
      UNION
      SELECT legacy_import.thread_id
      FROM orchestration_v2_legacy_imports AS legacy_import
      WHERE legacy_import.transcript_imported_at IS NULL
    )
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]?.count ?? 0),
    Effect.mapError(
      (cause) => new LegacyV1ThreadImportError({ operation: "inspect pending", cause }),
    ),
  );

  // Both results are final for this process: transcript_imported_at never resets, and only startup shell reconciliation creates legacy rows.
  const confirmedTranscriptThreadIds = new Set<ThreadId>();

  const ensureTranscriptBase = (threadId: ThreadId) =>
    transcriptImports.withLock(
      threadId,
      Effect.gen(function* () {
        const imports = yield* sql<LegacyImportRow>`
          SELECT thread_id, transcript_imported_at
          FROM orchestration_v2_legacy_imports
          WHERE thread_id = ${threadId}
          LIMIT 1
        `.pipe(NodeSqliteClient.readOnly);
        const imported = imports[0];
        if (imported === undefined || imported.transcript_imported_at !== null) {
          confirmedTranscriptThreadIds.add(threadId);
          return { importedThreadCount: 0, importedMessageCount: 0 };
        }
        const importedAt = yield* DateTime.now;
        let cursor: MessageCursor | undefined;
        let messageCount = 0;
        let importedMessageCount = 0;
        do {
          const messages = yield* listMessageBatch(threadId, cursor);
          cursor = messages.length === TRANSCRIPT_MESSAGE_BATCH_SIZE ? messages.at(-1) : undefined;
          const batch: Array<LegacyMessageRow> = [];
          for (const message of messages) {
            messageCount += 1;
            if (message.imported === 0) batch.push({ ...message, ordinal: messageCount });
          }
          if (batch.length === 0) continue;
          yield* Effect.forEach(
            batch,
            (message) =>
              sql`
                INSERT INTO orchestration_v2_turn_item_positions (
                  thread_id,
                  turn_item_id,
                  ordinal
                )
                VALUES (
                  ${threadId},
                  ${TurnItemId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${message.message_id}`)},
                  ${message.ordinal}
                )
                ON CONFLICT(thread_id, turn_item_id) DO NOTHING
              `,
            { discard: true },
          );
          yield* eventSink.write({
            events: batch.flatMap((message) => messageEvents(message, importedAt)),
          });
          importedMessageCount += batch.length;
          yield* Effect.yieldNow;
        } while (cursor !== undefined);
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          UPDATE orchestration_v2_legacy_imports
          SET
            transcript_imported_at = ${now},
            imported_message_count = ${messageCount},
            last_error = NULL
          WHERE thread_id = ${threadId}
        `;
        confirmedTranscriptThreadIds.add(threadId);
        return {
          importedThreadCount: 1,
          importedMessageCount,
        };
      }),
    );

  const ensureTranscript = (threadId: ThreadId) =>
    confirmedTranscriptThreadIds.has(threadId)
      ? Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 })
      : ensureTranscriptBase(threadId).pipe(
          Effect.mapError(
            (cause) =>
              new LegacyV1ThreadImportError({
                operation: "hydrate transcript for",
                threadId,
                cause,
              }),
          ),
        );

  const importPendingTranscripts = Effect.gen(function* () {
    const rows = yield* sql<LegacyImportRow>`
      SELECT thread_id, transcript_imported_at
      FROM orchestration_v2_legacy_imports
      WHERE transcript_imported_at IS NULL
      ORDER BY shell_imported_at ASC, thread_id ASC
    `.pipe(NodeSqliteClient.readOnly);
    let importedThreadCount = 0;
    let importedMessageCount = 0;
    for (const row of rows) {
      const result = yield* ensureTranscript(ThreadId.make(row.thread_id)).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) =>
            Effect.logWarning("Failed to hydrate migrated v1 thread transcript", {
              threadId: row.thread_id,
              cause,
            }).pipe(
              Effect.andThen(() =>
                sql`
                    UPDATE orchestration_v2_legacy_imports
                    SET last_error = 'Transcript hydration failed; retry on next open.'
                    WHERE thread_id = ${row.thread_id}
                  `.pipe(
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterrupts(cause),
                    () => Effect.void,
                  ),
                ),
              ),
              Effect.as({ importedThreadCount: 0, importedMessageCount: 0 }),
            ),
        ),
      );
      importedThreadCount += result.importedThreadCount;
      importedMessageCount += result.importedMessageCount;
      yield* Effect.yieldNow;
    }
    return { importedThreadCount, importedMessageCount };
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.failCause(Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)))
        : Effect.logWarning("Legacy v1 transcript background import stopped", { cause }).pipe(
            Effect.as({ importedThreadCount: 0, importedMessageCount: 0 }),
          ),
    ),
  );

  return LegacyV1ThreadImporter.of({
    pendingThreadCount,
    reconcileShells,
    ensureTranscript,
    importPendingTranscripts,
  });
});

export const layer: Layer.Layer<
  LegacyV1ThreadImporter,
  never,
  EventSink.EventSinkV2 | SqlClient.SqlClient
> = Layer.effect(LegacyV1ThreadImporter, make);
