import {
  CHAT_REPLY_EDIT_TOOL_NAME,
  CHAT_REPLY_MAX_PATHS,
  CHAT_REPLY_MAX_TEXT_LENGTH,
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_REPLY_TOOL_NAME,
  chatReplyTurnItemIdForMessageId,
  CommandId,
  isChatReplyMessageId,
  isChatThread,
  MessageId,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
  type ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { dispatchFailure, unavailable } from "../../mcp/threadAccess.ts";
import * as AttachmentClaims from "../../orchestration-v2/AttachmentClaims.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import type { OrchestratorV2Error } from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { dispatchWasNotAccepted } from "../../orchestration-v2/ThreadMessageIntake.ts";
import * as OrchestrationCommandReceipts from "../../persistence/OrchestrationCommandReceipts.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ChatMcpAccess from "./ChatMcpAccess.ts";
import {
  ingestChatReplyAttachments,
  releaseUnusedChatReplyAttachments,
} from "./ChatReplyAttachments.ts";

const ChatReplyTool = Tool.make(CHAT_REPLY_TOOL_NAME, {
  description:
    "Send a reply visible to the user in this Chat thread. Pass text, local file paths inside the workspace or /tmp, or both.",
  parameters: Schema.Struct({
    text: Schema.optional(
      Schema.String.check(Schema.isMaxLength(CHAT_REPLY_MAX_TEXT_LENGTH)).annotate({
        description: "Markdown reply text.",
      }),
    ),
    paths: Schema.optional(
      Schema.Array(TrimmedNonEmptyString)
        .check(Schema.isMinLength(1), Schema.isMaxLength(CHAT_REPLY_MAX_PATHS))
        .annotate({
          description: "Local file paths (inside the thread workspace or /tmp) to attach.",
        }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    id: MessageId,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
    Path.Path,
    Digest.Digest,
    SecureRandom.SecureRandom,
    DocumentText.DocumentText,
  ],
})
  .annotate(Tool.Title, "Send a chat reply")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, ChatMcpAccess.chatThreadsOnly)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

const ChatReplyEditTool = Tool.make(CHAT_REPLY_EDIT_TOOL_NAME, {
  description:
    "Edit a previously sent Chat reply by its id. Keeps any existing attachments unchanged.",
  parameters: Schema.Struct({
    id: MessageId.annotate({ description: "Id returned by chat_reply." }),
    text: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(CHAT_REPLY_MAX_TEXT_LENGTH),
    ).annotate({ description: "Replacement Markdown text." }),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    id: MessageId,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Edit a chat reply")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, ChatMcpAccess.chatThreadsOnly)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const ChatReplyToolkit = Toolkit.make(ChatReplyTool, ChatReplyEditTool);

function stablePart(value: string): string {
  return encodeURIComponent(value);
}

function stableCommandId(input: {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly operation: string;
  readonly requestKey: string;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
    ].join(":"),
  );
}

const deterministicReplyKey = Effect.fn("ChatReplyTools.deterministicReplyKey")(function* (
  threadId: ThreadId,
  requestNamespace: string,
  clientRequestId: string,
) {
  const digest = yield* Digest.Digest;
  const payload = [threadId, requestNamespace, clientRequestId].map(stablePart).join(":");
  const bytes = yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(payload))
    .pipe(Effect.orDie);
  return Hex.encode(bytes).slice(0, 24);
});

const readThreadReceipt = Effect.fn("ChatReplyTools.readThreadReceipt")(function* (
  commandId: CommandId,
) {
  const receipts = yield* Effect.serviceOption(CommandReceiptStore.CommandReceiptStoreV2);
  if (Option.isSome(receipts)) {
    return yield* receipts.value
      .getByCommandId(commandId)
      .pipe(Effect.map(Option.map((receipt) => ({ status: receipt.status }))));
  }
  const repository = yield* Effect.serviceOption(
    OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository,
  );
  if (Option.isSome(repository)) {
    return yield* repository.value
      .getByCommandId({ commandId })
      .pipe(
        Effect.map((found) =>
          Option.filter(found, (receipt) => receipt.aggregateKind === "thread").pipe(
            Option.map((receipt) => ({ status: receipt.status })),
          ),
        ),
      );
  }
  return yield* Effect.fail("CommandReceiptStore is unavailable.");
});

function chatReplyDispatchFailure(
  error:
    | OrchestratorV2Error
    | ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
): OrchestratorMcpFailure {
  if (
    error._tag === "OrchestratorCommandRejectedError" &&
    typeof error.cause === "string" &&
    error.cause.length > 0
  ) {
    return new OrchestratorMcpFailure({
      code: "invalid_request",
      message: Array.from(error.cause).slice(0, 1000).join(""),
    });
  }
  if (error._tag === "OrchestratorCommandPreviouslyRejectedError") {
    return new OrchestratorMcpFailure({
      code: "invalid_request",
      message: Array.from(error.detail).slice(0, 1000).join(""),
    });
  }
  return dispatchFailure(error);
}

export const refuseSendToUserInChatThread = Effect.fn(
  "ChatReplyTools.refuseSendToUserInChatThread",
)(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread !== undefined && scope.chatThread === true) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Use `chat_reply` in Chat threads instead of `send_to_user`.",
    });
  }
});

const resolveActiveChatRun = Effect.fn("ChatReplyTools.resolveActiveChatRun")(function* (
  operation: string,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadScope = yield* McpInvocationContext.requireThreadScope(scope, operation);
  const threadId = threadScope.thread.threadId;

  const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  if (Option.isSome(mcpSessions)) {
    const activeSession = yield* mcpSessions.value.read(threadId);
    if (
      activeSession === undefined ||
      activeSession.providerSessionId !== threadScope.thread.providerSessionId
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "parent_not_active",
        message: "This MCP provider session is no longer active for this thread.",
      });
    }
  }

  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projection = yield* threads
    .getThreadRecords(threadId, ["runs"], {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    })
    .pipe(Effect.mapError(unavailable));
  if (!isChatThread(projection.thread)) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `\`${operation}\` is only available in Chat threads.`,
    });
  }
  if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "parent_not_active",
      message: "The calling thread is no longer active.",
    });
  }
  const run = ThreadManagementService.latestActiveRun(projection);
  if (
    run === undefined ||
    run.rootNodeId === null ||
    run.providerInstanceId !== threadScope.thread.providerInstanceId
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "parent_not_active",
      message: `\`${operation}\` requires an active run owned by this MCP provider session.`,
    });
  }
  return {
    scope: threadScope,
    threads,
    thread: projection.thread,
    run,
    nodeId: run.rootNodeId,
  } as const;
});

const handlers = {
  [CHAT_REPLY_TOOL_NAME]: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const text = input.text ?? "";
      const paths = input.paths ?? [];
      if (text.trim().length === 0 && paths.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Provide non-empty `text` or at least one file in `paths`.",
        });
      }

      const { scope, threads, thread, run, nodeId } =
        yield* resolveActiveChatRun(CHAT_REPLY_TOOL_NAME);
      const random = yield* SecureRandom.SecureRandom;
      const requestKey = input.clientRequestId ?? (yield* random.uuidV4());
      const commandId = stableCommandId({
        scope,
        operation: "chat-reply-publish",
        requestKey,
      });
      const replyKey =
        input.clientRequestId === undefined
          ? requestKey
          : yield* deterministicReplyKey(thread.id, scope.requestNamespace, input.clientRequestId);
      const messageId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}${replyKey}`);
      const turnItemId = chatReplyTurnItemIdForMessageId(messageId);

      const replayingWithPaths =
        paths.length > 0 && input.clientRequestId !== undefined
          ? yield* readThreadReceipt(commandId).pipe(
              Effect.map(Option.isSome),
              Effect.mapError(unavailable),
            )
          : false;

      let workspaceRoot: string | undefined;
      if (paths.length > 0 && !replayingWithPaths) {
        if (thread.worktreePath !== null) {
          workspaceRoot = thread.worktreePath;
        } else {
          const projects = yield* ProjectService.ProjectService;
          const project = yield* projects
            .getById(thread.projectId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          workspaceRoot = Option.getOrUndefined(
            Option.map(project, (record) => record.workspaceRoot),
          );
        }
      }

      const ingested =
        paths.length === 0 || replayingWithPaths
          ? { attachments: [], writtenPaths: [] }
          : yield* ingestChatReplyAttachments({
              threadId: thread.id,
              workspaceRoot,
              paths,
            }).pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: error.message,
                  }),
              ),
            );

      const dispatched = yield* threads
        .dispatch({
          type: "chat.reply.publish",
          commandId,
          threadId: thread.id,
          runId: run.id,
          nodeId,
          messageId,
          turnItemId,
          text,
          attachments: ingested.attachments,
          expectedProviderSessionId: scope.thread.providerSessionId,
        })
        .pipe(
          Effect.tap((result) =>
            releaseUnusedChatReplyAttachments(
              ingested.writtenPaths,
              result.storedEvents.flatMap(({ event }) =>
                event.type === "message.updated" ? event.payload.attachments : [],
              ),
            ),
          ),
          Effect.tapError((error) =>
            dispatchWasNotAccepted(error)
              ? AttachmentClaims.releaseClaimedAttachments(ingested.writtenPaths)
              : Effect.void,
          ),
          Effect.onInterrupt(() =>
            ingested.writtenPaths.length === 0
              ? Effect.void
              : readThreadReceipt(commandId).pipe(
                  Effect.map(
                    (receipt) => Option.isSome(receipt) && receipt.value.status === "accepted",
                  ),
                  Effect.orElseSucceed(() => true),
                  Effect.flatMap((committed) =>
                    committed
                      ? Effect.void
                      : AttachmentClaims.releaseClaimedAttachments(ingested.writtenPaths),
                  ),
                ),
          ),
          Effect.mapError(chatReplyDispatchFailure),
        );

      const messageUpdated = dispatched.storedEvents.find(
        ({ event }) => event.type === "message.updated",
      )?.event;
      const committedMessageId =
        messageUpdated?.type === "message.updated" ? messageUpdated.payload.id : messageId;

      return {
        ok: true as const,
        id: committedMessageId,
        message: "Reply sent to the user.",
      };
    }),
  ),
  [CHAT_REPLY_EDIT_TOOL_NAME]: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      if (!isChatReplyMessageId(input.id)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Message \`${input.id}\` is not a Chat reply id.`,
        });
      }
      if (input.text.trim().length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Replacement text cannot be empty.",
        });
      }

      const { scope, threads, thread, run } =
        yield* resolveActiveChatRun(CHAT_REPLY_EDIT_TOOL_NAME);
      const random = yield* SecureRandom.SecureRandom;
      const requestKey = input.clientRequestId ?? (yield* random.uuidV4());
      const commandId = stableCommandId({
        scope,
        operation: "chat-reply-edit",
        requestKey: `${input.id}:${requestKey}`,
      });

      yield* threads
        .dispatch({
          type: "chat.reply.edit",
          commandId,
          threadId: thread.id,
          runId: run.id,
          messageId: input.id,
          text: input.text,
          expectedProviderSessionId: scope.thread.providerSessionId,
        })
        .pipe(Effect.mapError(chatReplyDispatchFailure));

      return {
        ok: true as const,
        id: input.id,
        message: "Chat reply updated.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ChatReplyToolkit.tools>;

export const layerHandlers = McpToolAccess.toLayer(ChatReplyToolkit, handlers);
