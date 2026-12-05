import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  CHAT_THREAD_TAG,
  COMPOSER_CONTEXT_LABEL_MAX_CHARS,
  ChatAttachment,
  CommandId,
  ComposerContextId,
  MessageId,
  ModelSelection,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
  isChatThread,
  type EnvironmentAuthInvalidError,
  type EnvironmentInternalError,
  type EnvironmentResourceNotFoundError,
  type EnvironmentScopeRequiredError,
  type OrchestrationMessageContext,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ByteSize from "effect/ByteSize";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { issueAssetUrl } from "../../assets/AssetAccess.ts";
import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentNotFound,
  failEnvironmentScopeRequired,
} from "../../auth/http.ts";
import { API_MAX_BODY_BYTES } from "../../http.ts";
import { firstLineTitle } from "../../mcp/firstLineTitle.ts";
import * as AttachmentClaims from "../../orchestration-v2/AttachmentClaims.ts";
import { isProviderSignOutPrompt } from "../../orchestration-v2/CommandPolicy.ts";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStoreV2 from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../orchestration-v2/ThreadMessageIntake.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { requestUrl } from "../../requestUrl.ts";
import * as ChatHistory from "./ChatHistory.ts";
import { resolveChatHttpLaunchDefaults } from "./launchDefaults.ts";
import { isOrchestratorWorkerHistoryPrunedError } from "../workerThreadPrune/sealedWorkerThreads.ts";

const CHAT_THREADS_PATH = "/api/chat/threads" as const;
const CHAT_THREAD_MESSAGES_PATH = "/api/chat/threads/:threadId/messages" as const;

const DEFAULT_LIST_LIMIT = 50;
const MIN_LIST_LIMIT = 1;
const MAX_LIST_LIMIT = 200;

const NO_STORE = { "cache-control": "no-store" } as const;

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);

const ChatExternalAuthor = TrimmedNonEmptyString.check(
  Schema.isMaxLength(COMPOSER_CONTEXT_LABEL_MAX_CHARS),
  Schema.isPattern(/^[^\r\n\u0000-\u001f\u007f]+$/),
);
const ChatRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

const CreateChatThreadBody = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  text: Schema.optional(
    Schema.String.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  ),
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  attachments: Schema.optional(
    Schema.Array(ChatAttachment).check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
  author: Schema.optional(ChatExternalAuthor),
  requestId: Schema.optional(ChatRequestId),
});

const SendChatMessageBody = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  text: Schema.String.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  attachments: Schema.optional(
    Schema.Array(ChatAttachment).check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
  author: Schema.optional(ChatExternalAuthor),
  requestId: Schema.optional(ChatRequestId),
});

const decodeCreateChatThreadBody = Schema.decodeUnknownEffect(CreateChatThreadBody);
const decodeSendChatMessageBody = Schema.decodeUnknownEffect(SendChatMessageBody);
const decodeModelSelectionJson = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));

class ChatHttpBadRequestError extends Schema.TaggedError<ChatHttpBadRequestError>()(
  "ChatHttpBadRequestError",
  {
    code: Schema.Literal("invalid_request"),
    message: Schema.String,
  },
) {
  [HttpServerRespondable.symbol]() {
    return Effect.succeed(
      HttpServerResponse.jsonUnsafe(
        { code: this.code, message: this.message },
        { status: 400, headers: NO_STORE },
      ),
    );
  }
}

class ChatHttpConflictError extends Schema.TaggedError<ChatHttpConflictError>()(
  "ChatHttpConflictError",
  {
    code: Schema.Literal("worker_history_pruned"),
    message: Schema.String,
  },
) {
  [HttpServerRespondable.symbol]() {
    return Effect.succeed(
      HttpServerResponse.jsonUnsafe(
        { code: this.code, message: this.message },
        { status: 409, headers: NO_STORE },
      ),
    );
  }
}

const badRequest = (message: string) =>
  Effect.fail(new ChatHttpBadRequestError({ code: "invalid_request", message }));
const workerHistoryPruned = (message: string) =>
  Effect.fail(new ChatHttpConflictError({ code: "worker_history_pruned", message }));

type ChatThreadStatusFilter = "open" | "done" | "all";

interface ChatThreadSummaryRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly project_name: string | null;
  readonly title: string;
  readonly archived_at: string | null;
  readonly settled_override: string | null;
  readonly busy: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ChatThreadSummary {
  readonly id: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly title: string;
  readonly status: "open" | "done";
  readonly busy: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function toChatThreadSummary(row: ChatThreadSummaryRow): ChatThreadSummary {
  const open = row.archived_at === null && row.settled_override !== "settled";
  return {
    id: row.thread_id,
    projectId: row.project_id,
    projectName: row.project_name ?? row.project_id,
    title: row.title,
    status: open ? "open" : "done",
    busy: row.busy === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseStatusFilter(
  raw: string | null,
): Effect.Effect<ChatThreadStatusFilter, ChatHttpBadRequestError> {
  if (raw === null || raw === "") return Effect.succeed("open");
  if (raw === "open" || raw === "done" || raw === "all") return Effect.succeed(raw);
  return badRequest("Invalid status query parameter. Use open, done, or all.");
}

function parseClampedLimit(raw: string | null): Effect.Effect<number, ChatHttpBadRequestError> {
  if (raw === null || raw === "") return Effect.succeed(DEFAULT_LIST_LIMIT);
  if (!/^-?\d+$/.test(raw.trim())) {
    return badRequest("Invalid limit query parameter.");
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed)) {
    return badRequest("Invalid limit query parameter.");
  }
  return Effect.succeed(Math.min(MAX_LIST_LIMIT, Math.max(MIN_LIST_LIMIT, parsed)));
}

function nonEmptyQueryParam(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function buildExternalAuthorContext(
  author: string | undefined,
): OrchestrationMessageContext | undefined {
  if (author === undefined) return undefined;
  return {
    version: 1,
    records: [
      {
        version: 1,
        contextId: ComposerContextId.make(ChatHistory.CHAT_EXTERNAL_AUTHOR_CONTEXT_ID),
        kind: ChatHistory.CHAT_EXTERNAL_AUTHOR_CONTEXT_KIND,
        label: author,
        payload: { author },
      },
    ],
  };
}

function deterministicKeyBytes(parts: ReadonlyArray<string>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(parts));
}

const deterministicCommandId = Effect.fn("ChatModeHttp.deterministicCommandId")(function* (
  prefix: "chat-http:launch" | "chat-http:send",
  parts: ReadonlyArray<string>,
) {
  const digest = yield* Digest.Digest;
  const bytes = deterministicKeyBytes([prefix, ...parts]);
  const hash = yield* digest.digest(Digest.sha256, bytes);
  return CommandId.make(`${prefix}:${Hex.encode(hash)}`);
});

const randomCommandId = Effect.fn("ChatModeHttp.randomCommandId")(function* (
  prefix: "chat-http:launch" | "chat-http:send",
) {
  const random = yield* SecureRandom.SecureRandom;
  return CommandId.make(`${prefix}:${yield* random.uuidV4()}`);
});

const authenticateChatRequest = Effect.fnUntraced(function* (
  scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(scope)) {
    return yield* failEnvironmentScopeRequired(scope);
  }
  return session;
});

const readJsonBody = Effect.fn("ChatModeHttp.readJsonBody")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined && Number(contentLength) > API_MAX_BODY_BYTES) {
    return yield* badRequest("Request body exceeds the maximum allowed size.");
  }
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
    Effect.mapError(
      () =>
        new ChatHttpBadRequestError({
          code: "invalid_request",
          message: "Request body must be valid JSON.",
        }),
    ),
  );
});

interface ThreadLaunchStateRow {
  readonly project_id: string;
  readonly deleted_at: string | null;
  readonly model_selection_json: string | null;
}

interface ThreadLaunchState {
  readonly projectId: ProjectId;
  readonly deleted: boolean;
  readonly modelSelection: ModelSelection | undefined;
}

const queryThreadLaunchState = Effect.fn("ChatModeHttp.queryThreadLaunchState")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
): Effect.fn.Return<ThreadLaunchState | null, SqlError.SqlError> {
  const [row] = yield* sql<ThreadLaunchStateRow>`
    SELECT
      t.project_id,
      t.deleted_at,
      CASE WHEN json_valid(t.payload_json)
        THEN json_extract(t.payload_json, '$.modelSelection')
        ELSE NULL
      END AS model_selection_json
    FROM orchestration_v2_projection_threads AS t
    WHERE t.thread_id = ${threadId}
    LIMIT 1
  `.pipe(NodeSqliteClient.readOnly);
  if (row === undefined) return null;
  if (row.deleted_at !== null) {
    return {
      projectId: ProjectId.make(row.project_id),
      deleted: true,
      modelSelection: undefined,
    };
  }
  const modelSelection =
    row.model_selection_json === null
      ? undefined
      : Option.getOrUndefined(decodeModelSelectionJson(row.model_selection_json));
  return {
    projectId: ProjectId.make(row.project_id),
    deleted: false,
    modelSelection,
  };
});

function isDeletedThreadLaunchCause(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const tag = "_tag" in cause && typeof cause._tag === "string" ? cause._tag : undefined;
  if (
    tag === "ThreadManagementThreadNotFoundError" ||
    tag === "ProjectionStoreThreadNotFoundError"
  ) {
    return true;
  }
  if (tag === "OrchestratorCommandRejectedError") {
    const reason = "cause" in cause && typeof cause.cause === "string" ? cause.cause : "";
    return reason.toLowerCase().includes("deleted");
  }
  if (tag === "OrchestratorCommandPreviouslyRejectedError") {
    const detail = "detail" in cause && typeof cause.detail === "string" ? cause.detail : "";
    return detail.toLowerCase().includes("deleted");
  }
  return false;
}

const queryChatThreadSummary = Effect.fn("ChatModeHttp.queryChatThreadSummary")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const [row] = yield* sql<ChatThreadSummaryRow>`
    SELECT
      t.thread_id,
      t.project_id,
      p.title AS project_name,
      t.title,
      t.archived_at,
      json_extract(t.payload_json, '$.settledOverride') AS settled_override,
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS r
        WHERE r.thread_id = t.thread_id
          AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      ) AS busy,
      t.created_at,
      t.updated_at
    FROM orchestration_v2_projection_threads AS t
    LEFT JOIN projection_projects AS p ON p.project_id = t.project_id
    WHERE t.thread_id = ${threadId}
      AND t.deleted_at IS NULL
      AND json_valid(t.payload_json)
      AND json_type(t.payload_json, '$.tags') = 'array'
      AND EXISTS (
        SELECT 1 FROM json_each(t.payload_json, '$.tags') AS chat_tag
        WHERE chat_tag.value = ${CHAT_THREAD_TAG}
      )
    LIMIT 1
  `.pipe(NodeSqliteClient.readOnly);
  return row === undefined ? null : toChatThreadSummary(row);
});

const queryChatThreadList = Effect.fn("ChatModeHttp.queryChatThreadList")(function* (
  sql: SqlClient.SqlClient,
  options: {
    readonly status: ChatThreadStatusFilter;
    readonly projectId?: string | undefined;
    readonly limit: number;
  },
) {
  const rows = yield* sql<ChatThreadSummaryRow>`
    SELECT
      t.thread_id,
      t.project_id,
      p.title AS project_name,
      t.title,
      t.archived_at,
      json_extract(t.payload_json, '$.settledOverride') AS settled_override,
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS r
        WHERE r.thread_id = t.thread_id
          AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      ) AS busy,
      t.created_at,
      t.updated_at
    FROM orchestration_v2_projection_threads AS t
    LEFT JOIN projection_projects AS p ON p.project_id = t.project_id
    WHERE t.deleted_at IS NULL
      AND json_valid(t.payload_json)
      AND json_type(t.payload_json, '$.tags') = 'array'
      AND EXISTS (
        SELECT 1 FROM json_each(t.payload_json, '$.tags') AS chat_tag
        WHERE chat_tag.value = ${CHAT_THREAD_TAG}
      )
      AND COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
      AND COALESCE(json_type(t.payload_json, '$.lineage.sideChat'), '') <> 'true'
      AND COALESCE(json_type(t.payload_json, '$.lineage.workflowStep'), '') <> 'true'
      AND json_extract(t.payload_json, '$.delegatedFrom') IS NULL
      ${options.projectId === undefined ? sql`` : sql`AND t.project_id = ${options.projectId}`}
      ${
        options.status === "open"
          ? sql`AND t.archived_at IS NULL AND COALESCE(json_extract(t.payload_json, '$.settledOverride'), '') <> 'settled'`
          : options.status === "done"
            ? sql`AND (t.archived_at IS NOT NULL OR json_extract(t.payload_json, '$.settledOverride') = 'settled')`
            : sql``
      }
    ORDER BY t.updated_at DESC, t.created_at DESC, t.thread_id DESC
    LIMIT ${options.limit}
  `.pipe(NodeSqliteClient.readOnly);
  return rows.map(toChatThreadSummary);
});

const catchChatHttpErrors = <R>(
  effect: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    | ChatHttpBadRequestError
    | ChatHttpConflictError
    | EnvironmentAuthInvalidError
    | EnvironmentScopeRequiredError
    | EnvironmentResourceNotFoundError
    | EnvironmentInternalError,
    R
  >,
) =>
  effect.pipe(
    Effect.catchTags({
      ChatHttpBadRequestError: HttpServerRespondable.toResponse,
      ChatHttpConflictError: HttpServerRespondable.toResponse,
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      EnvironmentResourceNotFoundError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
    }),
    Effect.map((response) => HttpServerResponse.setHeaders(response, NO_STORE)),
  );

const listThreadsRoute = HttpRouter.add(
  "GET",
  CHAT_THREADS_PATH,
  catchChatHttpErrors(
    Effect.gen(function* () {
      yield* authenticateChatRequest(AuthOrchestrationReadScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = requestUrl(request);
      if (Option.isNone(url)) {
        return yield* badRequest("Invalid request URL.");
      }
      const status = yield* parseStatusFilter(url.value.searchParams.get("status"));
      const limit = yield* parseClampedLimit(url.value.searchParams.get("limit"));
      const projectId = nonEmptyQueryParam(url.value.searchParams.get("projectId"));

      const sql = yield* SqlClient.SqlClient;
      const threads = yield* queryChatThreadList(sql, { status, projectId, limit }).pipe(
        Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)),
      );
      return HttpServerResponse.jsonUnsafe({ threads }, { status: 200, headers: NO_STORE });
    }),
  ),
);

const listMessagesRoute = Layer.unwrap(
  Effect.map(ProjectionStoreV2.ProjectionStoreV2, (projections) =>
    HttpRouter.add(
      "GET",
      CHAT_THREAD_MESSAGES_PATH,
      catchChatHttpErrors(
        Effect.gen(function* () {
          yield* authenticateChatRequest(AuthOrchestrationReadScope);
          const params = yield* HttpRouter.params;
          const rawThreadId = params.threadId?.trim() ?? "";
          if (rawThreadId.length === 0) {
            return yield* failEnvironmentNotFound("thread_not_found");
          }
          const threadId = ThreadId.make(rawThreadId);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const url = requestUrl(request);
          if (Option.isNone(url)) {
            return yield* badRequest("Invalid request URL.");
          }
          const limit = yield* parseClampedLimit(url.value.searchParams.get("limit"));
          const before = nonEmptyQueryParam(url.value.searchParams.get("before"));
          const after = nonEmptyQueryParam(url.value.searchParams.get("after"));

          const sql = yield* SqlClient.SqlClient;
          const { thread, published } = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const thread = yield* queryChatThreadSummary(sql, threadId);
                if (thread === null) {
                  return { thread: null, published: null };
                }
                const published = yield* ChatHistory.listChatPublishedMessages(sql, threadId, {
                  limit,
                  before,
                  after,
                  getForkSourceRunIds: (id) => projections.getForkSourceRunIds(id),
                });
                return { thread, published };
              }),
            )
            .pipe(
              NodeSqliteClient.readOnly,
              Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)),
            );

          if (thread === null || published === null || published.kind !== "chat") {
            return yield* failEnvironmentNotFound("thread_not_found");
          }

          const allowedSegments = new Set(
            published.segmentThreadIds
              .map((id) => toSafeThreadAttachmentSegment(id))
              .filter((segment): segment is string => segment !== null),
          );

          const messages = yield* Effect.forEach(
            published.messages,
            (message) =>
              Effect.gen(function* () {
                const attachments = yield* Effect.forEach(
                  message.attachments,
                  (attachment) =>
                    Effect.gen(function* () {
                      const segment = parseThreadSegmentFromAttachmentId(attachment.id);
                      if (segment === null || !allowedSegments.has(segment)) {
                        return null;
                      }
                      const issued = yield* issueAssetUrl({
                        resource: {
                          _tag: "attachment",
                          attachmentId: attachment.id,
                          fileName: attachment.name,
                          mimeType: attachment.mimeType,
                        },
                      }).pipe(Effect.option);
                      if (Option.isNone(issued)) {
                        return null;
                      }
                      return {
                        id: attachment.id,
                        type: attachment.type,
                        name: attachment.name,
                        mimeType: attachment.mimeType,
                        sizeBytes: attachment.sizeBytes,
                        assetUrl: issued.value.relativeUrl,
                      };
                    }),
                  { concurrency: 4 },
                ).pipe(
                  Effect.map((entries) =>
                    entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null),
                  ),
                );
                return {
                  id: message.id,
                  role: message.role,
                  text: message.text,
                  ...(message.author === undefined ? {} : { author: message.author }),
                  createdAt: message.createdAt,
                  updatedAt: message.updatedAt,
                  ...(message.editedAt === undefined ? {} : { editedAt: message.editedAt }),
                  attachments,
                };
              }),
            { concurrency: 4 },
          );

          return HttpServerResponse.jsonUnsafe(
            { thread, messages },
            { status: 200, headers: NO_STORE },
          );
        }),
      ),
    ),
  ),
);

const resolveDefaultProjectId = Effect.fn("ChatModeHttp.resolveDefaultProjectId")(function* () {
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  return yield* folders.ensureScratchProject.pipe(
    Effect.map((result) => result.projectId),
    Effect.catch(
      (error): Effect.Effect<never, ChatHttpBadRequestError | EnvironmentInternalError> =>
        error._tag === "ScratchUnavailableError"
          ? badRequest(`${error.message} Pass projectId explicitly.`)
          : failEnvironmentInternal("internal_error", error),
    ),
  );
});

const createThreadRoute = Layer.unwrap(
  Effect.map(KeyedLock.make<CommandId>(), (launchLock) =>
    HttpRouter.add(
      "POST",
      CHAT_THREADS_PATH,
      catchChatHttpErrors(
        Effect.gen(function* () {
          const session = yield* authenticateChatRequest(AuthOrchestrationOperateScope);
          const rawBody = yield* readJsonBody();
          const body = yield* decodeCreateChatThreadBody(rawBody).pipe(
            Effect.mapError(
              () =>
                new ChatHttpBadRequestError({
                  code: "invalid_request",
                  message: "Invalid create chat thread payload.",
                }),
            ),
          );
          const attachments = body.attachments ?? [];
          if (
            attachments.some(
              (attachment) => !AttachmentClaims.attachmentIsPendingUpload(attachment),
            )
          ) {
            return yield* badRequest("A new thread accepts only pending attachment uploads.");
          }
          const hasInitialMessage = (body.text?.trim().length ?? 0) > 0 || attachments.length > 0;
          if (
            hasInitialMessage &&
            isProviderSignOutPrompt({ text: body.text ?? "", attachments }) &&
            !session.scopes.includes(AuthProvidersManageScope)
          ) {
            return yield* failEnvironmentScopeRequired(AuthProvidersManageScope);
          }

          const commandId =
            body.requestId === undefined
              ? yield* randomCommandId("chat-http:launch")
              : yield* deterministicCommandId("chat-http:launch", [
                  session.sessionId,
                  body.requestId,
                ]);
          const threadId = ThreadId.make(commandId);
          const messageId = MessageId.make(commandId);

          const executeLaunch = Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const threads = yield* ThreadManagement.ThreadManagementService;
            const hasLaunchReceipt =
              body.requestId === undefined ? false : yield* threads.hasReceipt(commandId);
            const launched =
              body.requestId === undefined
                ? null
                : yield* queryThreadLaunchState(sql, threadId).pipe(
                    Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)),
                  );
            if (launched?.deleted === true) {
              return yield* badRequest("The thread for this requestId was deleted.");
            }
            const launchedModel = launched?.modelSelection;
            const replaying = launchedModel !== undefined;

            const projectId =
              launched !== null && body.projectId === undefined
                ? launched.projectId
                : body.projectId !== undefined
                  ? body.projectId
                  : yield* resolveDefaultProjectId();

            if (launched !== null && replaying && launched.projectId !== projectId) {
              return yield* badRequest("A launch retry must use the original project.");
            }

            if (hasLaunchReceipt && launched !== null) {
              const existingMessages = yield* threads
                .getMessagesById(threadId, [messageId])
                .pipe(Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)));
              if (hasInitialMessage && !existingMessages.has(messageId)) {
                return yield* badRequest(
                  "A launch retry cannot add an initial message to a title-only thread.",
                );
              }
            }

            const project = replaying
              ? undefined
              : yield* ProjectService.ProjectService.pipe(
                  Effect.flatMap((projects) => projects.getById(projectId)),
                  Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)),
                  Effect.flatMap(
                    Option.match({
                      onNone: () => badRequest("The project was not found."),
                      onSome: Effect.succeed,
                    }),
                  ),
                );

            const defaults = yield* resolveChatHttpLaunchDefaults({
              projectId,
              project,
              replaying,
              launchedModel,
              requestedRuntimeMode: body.runtimeMode,
              requestedInteractionMode: body.interactionMode,
              requestedModelSelection: body.modelSelection,
            }).pipe(
              Effect.catch(
                (error): Effect.Effect<never, ChatHttpBadRequestError | EnvironmentInternalError> =>
                  error.code === "invalid_request" ||
                  error.code === "model_unavailable" ||
                  error.code === "runtime_mode_escalation_denied" ||
                  error.code === "interaction_mode_escalation_denied"
                    ? badRequest(error.message)
                    : failEnvironmentInternal("internal_error", error),
              ),
            );

            const authorContext = buildExternalAuthorContext(body.author);
            const launchInput: ThreadLaunch.ThreadLaunchInput = {
              commandId,
              threadId,
              projectId,
              title: firstLineTitle(body.title) ?? body.title,
              titleRenamed: true,
              modelSelection: defaults.modelSelection,
              runtimeMode: defaults.runtimeMode,
              interactionMode: defaults.interactionMode,
              chat: true,
              workspaceStrategy: defaults.workspaceStrategy,
              ...(!hasInitialMessage
                ? {}
                : {
                    initialMessage: {
                      messageId,
                      text: body.text ?? "",
                      attachments,
                      ...(authorContext === undefined ? {} : { context: authorContext }),
                    },
                  }),
              createdBy: "user",
              creationSource: "mcp",
            };
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const result = yield* (
              hasLaunchReceipt
                ? launches.launch(launchInput)
                : ThreadMessageIntake.launchThread(launchInput)
            ).pipe(
              Effect.catch(
                (
                  error,
                ): Effect.Effect<
                  never,
                  ChatHttpBadRequestError | ChatHttpConflictError | EnvironmentInternalError
                > => {
                  if (error._tag === "AttachmentClaimError") {
                    return badRequest(error.message);
                  }
                  if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
                    return badRequest(error.message);
                  }
                  if (error._tag === "ThreadLaunchError") {
                    if (isOrchestratorWorkerHistoryPrunedError(error.cause)) {
                      return workerHistoryPruned(error.cause.message);
                    }
                    if (isAboveCeilingError(error.cause)) {
                      return badRequest(error.cause.message);
                    }
                    if (isDeletedThreadLaunchCause(error.cause)) {
                      return badRequest("The thread for this requestId was deleted.");
                    }
                    return queryThreadLaunchState(sql, threadId).pipe(
                      Effect.orElseSucceed(() => null),
                      Effect.flatMap(
                        (
                          state,
                        ): Effect.Effect<
                          never,
                          ChatHttpBadRequestError | EnvironmentInternalError
                        > =>
                          state?.deleted === true
                            ? badRequest("The thread for this requestId was deleted.")
                            : failEnvironmentInternal("internal_error", error),
                      ),
                    );
                  }
                  return failEnvironmentInternal("internal_error", error);
                },
              ),
            );

            const thread = result.projection.thread;
            const initialMessage = result.projection.messages.find(
              (candidate) => candidate.id === messageId,
            );
            const run = result.projection.runs.find(
              (candidate) => candidate.userMessageId === messageId,
            );
            return HttpServerResponse.jsonUnsafe(
              {
                threadId: thread.id,
                title: thread.title,
                ...(initialMessage === undefined ? {} : { messageId: initialMessage.id }),
                ...(run === undefined ? {} : { runId: run.id }),
              },
              { status: 200, headers: NO_STORE },
            );
          });

          return yield* body.requestId === undefined
            ? executeLaunch
            : launchLock.withLock(commandId, executeLaunch);
        }),
      ),
    ),
  ),
);

const sendMessageRoute = HttpRouter.add(
  "POST",
  CHAT_THREAD_MESSAGES_PATH,
  catchChatHttpErrors(
    Effect.gen(function* () {
      const session = yield* authenticateChatRequest(AuthOrchestrationOperateScope);
      const params = yield* HttpRouter.params;
      const rawThreadId = params.threadId?.trim() ?? "";
      if (rawThreadId.length === 0) {
        return yield* failEnvironmentNotFound("thread_not_found");
      }
      const threadId = ThreadId.make(rawThreadId);
      const rawBody = yield* readJsonBody();
      const body = yield* decodeSendChatMessageBody(rawBody).pipe(
        Effect.mapError(
          () =>
            new ChatHttpBadRequestError({
              code: "invalid_request",
              message: "Invalid send chat message payload.",
            }),
        ),
      );

      const attachments = body.attachments ?? [];
      if (body.text.trim().length === 0 && attachments.length === 0) {
        return yield* badRequest("Message text or at least one attachment is required.");
      }

      const threads = yield* ThreadManagement.ThreadManagementService;
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)));
      if (
        shell === null ||
        shell.deletedAt !== null ||
        !isChatThread(shell) ||
        (body.projectId !== undefined && shell.projectId !== body.projectId)
      ) {
        return yield* failEnvironmentNotFound("thread_not_found");
      }
      if (shell.archivedAt !== null) {
        return yield* badRequest("Archived threads cannot receive messages.");
      }

      const threadSegment = toSafeThreadAttachmentSegment(shell.id);
      for (const attachment of attachments) {
        if (AttachmentClaims.attachmentIsPendingUpload(attachment)) continue;
        const segment = parseThreadSegmentFromAttachmentId(attachment.id);
        if (segment === null || threadSegment === null || segment !== threadSegment) {
          return yield* badRequest("Attachments must be pending uploads or owned by this thread.");
        }
      }

      if (
        isProviderSignOutPrompt({ text: body.text, attachments }) &&
        !session.scopes.includes(AuthProvidersManageScope)
      ) {
        return yield* failEnvironmentScopeRequired(AuthProvidersManageScope);
      }

      const commandId =
        body.requestId === undefined
          ? yield* randomCommandId("chat-http:send")
          : yield* deterministicCommandId("chat-http:send", [
              session.sessionId,
              shell.id,
              body.requestId,
            ]);
      const messageId = MessageId.make(commandId);
      const authorContext = buildExternalAuthorContext(body.author);
      const hasReceipt =
        body.requestId === undefined ? false : yield* threads.hasReceipt(commandId);
      const sendInput: ThreadManagement.ThreadManagementSendInput = {
        projectId: shell.projectId,
        commandId,
        threadId: shell.id,
        messageId,
        text: body.text,
        ...(authorContext === undefined ? {} : { context: authorContext }),
        attachments,
        mode: "auto",
        createdBy: "user",
        creationSource: "mcp",
      };

      const result = yield* (
        hasReceipt ? threads.sendToThread(sendInput) : ThreadMessageIntake.sendToThread(sendInput)
      ).pipe(
        Effect.catch(
          (
            error,
          ): Effect.Effect<
            never,
            | ChatHttpBadRequestError
            | ChatHttpConflictError
            | EnvironmentResourceNotFoundError
            | EnvironmentInternalError
          > => {
            if (error._tag === "OrchestratorWorkerHistoryPrunedError") {
              return workerHistoryPruned(error.message);
            }
            if (
              error._tag === "AttachmentClaimError" ||
              error._tag === "ThreadManagementThreadArchivedError" ||
              error._tag === "ThreadManagementProviderInstanceDisabledError" ||
              error._tag === "ThreadManagementRunOutputRejectedError" ||
              error._tag === "OrchestratorCommandRejectedError" ||
              error._tag === "OrchestratorCommandPreviouslyRejectedError" ||
              error._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
              error._tag === "OrchestratorProviderSelectionBusyError"
            ) {
              return badRequest(error.message);
            }
            if (error._tag === "ThreadManagementThreadNotFoundError") {
              return failEnvironmentNotFound("thread_not_found");
            }
            return failEnvironmentInternal("internal_error", error);
          },
        ),
      );

      return HttpServerResponse.jsonUnsafe(
        {
          threadId: shell.id,
          messageId: result.message.id,
          runId: result.run.id,
        },
        { status: 200, headers: NO_STORE },
      );
    }),
  ),
);

export const layer = Layer.mergeAll(
  listThreadsRoute,
  listMessagesRoute,
  createThreadRoute,
  sendMessageRoute,
);
