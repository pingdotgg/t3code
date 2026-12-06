import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import {
  type ChatAttachment,
  CommandId,
  EventId,
  type OrchestrationMessageContext,
  THREAD_MOVE_MESSAGE_NOT_SENT_CODE,
  threadMoveMessageId,
  threadMoveUserMessageId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkOrigin,
  type OrchestratorMcpThreadImportInput,
  type OrchestratorMcpThreadImportResult,
  type ProviderInteractionMode,
  ProjectId,
  type RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as AttachmentClaims from "./AttachmentClaims.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import { withoutGuestAttribution } from "./GuestShareDecider.ts";
import * as ImportedHistory from "./importedHistory.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const IMPORT_EVENT_PREFIX = "thread-import:v1";

/** What the move's divider says to the agent, when the user's own message follows it. */
const MOVED_HERE =
  "This thread was just moved here from another machine, with its conversation and with any code changes it had.";

/** The imported thread's events could not be written. */
export class ThreadImportWriteError extends Schema.TaggedError<ThreadImportWriteError>()(
  "ThreadImportWriteError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The thread could not be imported.";
  }
}

/** A retried import named another project than the one the thread landed in. */
export class ThreadImportProjectMismatchError extends Schema.TaggedError<ThreadImportProjectMismatchError>()(
  "ThreadImportProjectMismatchError",
  { threadId: ThreadId, existingProjectId: ProjectId },
) {
  override get message(): string {
    return `This handoff was already imported into another project (${this.existingProjectId}).`;
  }
}

/** A retried import came over another link than the one that moved the thread here. */
export class ThreadImportOtherLinkError extends Schema.TaggedError<ThreadImportOtherLinkError>()(
  "ThreadImportOtherLinkError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "This handoff was already imported over another link.";
  }
}

/** The message's attachments could not become the new thread's, so nothing was imported. */
export class ThreadImportAttachmentError extends Schema.TaggedError<ThreadImportAttachmentError>()(
  "ThreadImportAttachmentError",
  { threadId: ThreadId, reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export type ThreadImportError =
  | ThreadImportWriteError
  | ThreadImportAttachmentError
  | ThreadImportOtherLinkError
  | ThreadImportProjectMismatchError;

/** A checkout an import prepared for its thread. */
export interface ImportedWorkspace {
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly undo: Effect.Effect<void>;
}

/**
 * Creates a thread here from another environment's conversation. Its history is run-less and
 * marked imported, so the first run gets it as context whatever the provider. Ids derive from
 * the source thread and the handoff, so a retried import returns the first one's thread.
 */
export class ThreadImportService extends Context.Service<
  ThreadImportService,
  {
    readonly importThread: <E = never>(
      input: OrchestratorMcpThreadImportInput & {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
        /** Prepares the thread's checkout, only when this import creates the thread. */
        readonly workspace?: Effect.Effect<ImportedWorkspace, E>;
      },
    ) => Effect.Effect<OrchestratorMcpThreadImportResult, ThreadImportError | E>;
  }
>()("t3/orchestration-v2/ThreadImportService") {}

const make = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const crypto = yield* Digest.Digest;
  const imports = yield* KeyedLock.make<ThreadId>();
  const attachmentServices = Effect.provide(
    yield* Effect.context<
      ServerConfig.ServerConfig | FileSystem.FileSystem | DocumentText.DocumentText
    >(),
  );

  /** The thread an import of `source` creates here, the same on every retry. */
  const importedThreadId = (source: OrchestratorMcpThreadImportInput["source"]) =>
    crypto
      .digest(
        Digest.sha256,
        new TextEncoder().encode(
          `${source.environmentId}\n${source.threadId}\n${source.handoffId}`,
        ),
      )
      .pipe(
        Effect.map((digest) => ThreadId.make(`thread:import:${Hex.encode(digest).slice(0, 32)}`)),
        Effect.orDie,
      );

  const historyEvents = (
    threadId: ThreadId,
    messages: OrchestratorMcpThreadImportInput["messages"],
  ): ReadonlyArray<OrchestrationV2DomainEvent> =>
    messages.flatMap((message, index) =>
      ImportedHistory.importedMessageEvents({
        prefix: IMPORT_EVENT_PREFIX,
        threadId,
        index,
        message,
      }),
    );

  const importThread: ThreadImportService["Service"]["importThread"] = Effect.fn(
    "ThreadImportService.importThread",
  )(function* (input) {
    const threadId = yield* importedThreadId(input.source);
    // One import at a time per thread, through delivering its message: a retry that overlaps a
    // slow first attempt must find that message, not send or overwrite it.
    // The message's attachments become the thread's before it exists, so one that cannot be
    // kept fails the move cleanly instead of landing a stripped message.
    let claimed: AttachmentClaims.ClaimedAttachments | undefined;
    const imported = yield* imports.withLock(
      threadId,
      Effect.gen(function* () {
        const existing = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        let landed = existing;
        if (existing === null) {
          claimed =
            input.message === undefined
              ? undefined
              : yield* AttachmentClaims.claimPendingAttachments({
                  threadId,
                  attachments: input.message.attachments,
                }).pipe(
                  attachmentServices,
                  Effect.mapError(
                    (error) => new ThreadImportAttachmentError({ threadId, reason: error.message }),
                  ),
                );
          const releaseClaims = AttachmentClaims.releaseClaimedAttachments(
            claimed?.claimedPaths ?? [],
          ).pipe(attachmentServices, Effect.ignore);
          const workspace =
            input.workspace === undefined
              ? undefined
              : yield* input.workspace.pipe(Effect.tapError(() => releaseClaims));
          const now = yield* DateTime.now;
          const thread: OrchestrationV2AppThread = {
            createdBy: "agent",
            creationSource: "mcp",
            id: threadId,
            projectId: input.projectId,
            title: input.title,
            providerInstanceId: input.modelSelection.instanceId,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            branch: workspace === undefined ? (input.branch ?? null) : workspace.branch,
            worktreePath:
              workspace === undefined ? (input.worktreePath ?? null) : workspace.worktreePath,
            linkedPullRequest: null,
            branchPullRequest: null,
            activeProviderThreadId: null,
            historyOrigin: "v1_import",
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            unsettledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            activeOrderKey: null,
            lastVisitedAt: null,
            deletedAt: null,
          };
          landed = yield* sink
            .write({
              events: [
                {
                  id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
                  type: "thread.created",
                  threadId,
                  providerInstanceId: input.modelSelection.instanceId,
                  occurredAt: now,
                  payload: thread,
                },
                ...historyEvents(threadId, input.messages),
                // The user's own message follows; the divider says where the thread came from.
                ...(input.message === undefined
                  ? []
                  : ImportedHistory.importedMessageEvents({
                      prefix: IMPORT_EVENT_PREFIX,
                      threadId,
                      index: input.messages.length,
                      message: {
                        role: "user",
                        text: MOVED_HERE,
                        createdAt: DateTime.formatIso(now),
                      },
                      messageId: threadMoveMessageId(threadId),
                      linkedSender: movedFrom(input),
                    })),
              ],
            })
            .pipe(
              Effect.as(null),
              // A concurrent retry may have written the same events first.
              Effect.catchCause((cause) =>
                threads.getThreadShell(threadId).pipe(
                  Effect.orElseSucceed(() => null),
                  Effect.filterOrElse(
                    (raced): raced is NonNullable<typeof raced> => raced !== null,
                    () => Effect.failCause(cause),
                  ),
                ),
              ),
              // The checkout and the claimed files were for a thread that now does not exist.
              Effect.tapError(() => Effect.andThen(workspace?.undo ?? Effect.void, releaseClaims)),
              // An interrupt can land after the write committed; the thread then owns the checkout.
              Effect.onInterrupt(() =>
                threads.getThreadShell(threadId).pipe(
                  Effect.flatMap((written) =>
                    written === null ? (workspace?.undo ?? Effect.void) : Effect.void,
                  ),
                  // A lookup that fails says nothing about the write: keep the checkout.
                  Effect.ignore,
                ),
              ),
              Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })),
            );
        }
        // A retry, or the loser of a race, continues the thread only as the import that made it.
        if (landed !== null) {
          if (landed.projectId !== input.projectId) {
            return yield* new ThreadImportProjectMismatchError({
              threadId,
              existingProjectId: landed.projectId,
            });
          }
          if (landed.linkOrigin?.sessionId !== input.linkOrigin?.sessionId) {
            return yield* new ThreadImportOtherLinkError({ threadId });
          }
        }
        const created = landed === null;
        if (input.message === undefined) return { created, delivered: undefined };
        // A peer's message runs as the user's only as the one the thread was made with, on the
        // call that made it or a retry of that call; a later call cannot add one.
        if (!created && !(yield* madeWithMessage(threadId))) {
          yield* Effect.logWarning("thread-import.message-not-carried-at-creation", { threadId });
          return { created, delivered: { runId: null } };
        }
        return {
          created,
          delivered: yield* deliverMessage(threadId, input, input.message, claimed),
        };
      }).pipe(Effect.onError(() => releaseUndelivered(threadId, claimed))),
    );
    const runId =
      imported.delivered === undefined
        ? yield* startContinuation(threadId, input)
        : imported.delivered.runId;
    return { threadId, projectId: input.projectId, created: imported.created, runId };
  });

  const movedFrom = (input: OrchestratorMcpThreadImportInput) => ({
    environmentId: input.source.environmentId,
    threadId: input.source.threadId,
    title: input.title,
  });

  /** A thread made carrying a message holds the move's run-less divider, written with it. */
  const madeWithMessage = (threadId: ThreadId) =>
    threads.getMessagesById(threadId, [threadMoveMessageId(threadId)]).pipe(
      Effect.map((found) => {
        const divider = found.get(threadMoveMessageId(threadId));
        return divider?.runId === null && divider.creationSource === "server";
      }),
      Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })),
    );

  /**
   * Copies claimed for the user's message go once the thread is known not to hold it, so a
   * retry's own claim leaves none behind. A lookup that fails proves nothing: keep them.
   */
  const releaseUndelivered = (
    threadId: ThreadId,
    claimed: AttachmentClaims.ClaimedAttachments | undefined,
  ) =>
    claimed === undefined || claimed.claimedPaths.length === 0
      ? Effect.void
      : threads.getMessagesById(threadId, [threadMoveUserMessageId(threadId)]).pipe(
          Effect.flatMap((found) =>
            found.size > 0
              ? Effect.void
              : AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths).pipe(
                  attachmentServices,
                ),
          ),
          Effect.ignore,
        );

  /**
   * Sends the user's message the move carried, as theirs, once: a retried import finds it here.
   * One that cannot start stays in the thread as not sent, with why, so its user can send it again.
   * Runs under the import's lock. Anything short of recording the message fails the import, so
   * the source keeps the move uncertain and retries.
   */
  const deliverMessage = Effect.fn("ThreadImportService.deliverMessage")(function* (
    threadId: ThreadId,
    input: Parameters<ThreadImportService["Service"]["importThread"]>[0],
    message: NonNullable<OrchestratorMcpThreadImportInput["message"]>,
    /** Claimed when this import created the thread; a retry claims the pending uploads again. */
    claimedOnCreate: AttachmentClaims.ClaimedAttachments | undefined,
  ) {
    const messageId = threadMoveUserMessageId(threadId);
    const existing = yield* threads
      .getMessagesById(threadId, [messageId])
      .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
    const delivered = existing.get(messageId);
    if (delivered !== undefined) return { runId: delivered.runId };
    if (claimedOnCreate === undefined) {
      const claimed = yield* AttachmentClaims.claimPendingAttachments({
        threadId,
        attachments: message.attachments,
      }).pipe(
        attachmentServices,
        Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })),
      );
      return yield* sendMessage(threadId, input, message, claimed).pipe(
        Effect.onError(() => releaseUndelivered(threadId, claimed)),
      );
    }
    return yield* sendMessage(threadId, input, message, claimedOnCreate);
  });

  const sendMessage = Effect.fnUntraced(function* (
    threadId: ThreadId,
    input: Parameters<ThreadImportService["Service"]["importThread"]>[0],
    sent: NonNullable<OrchestratorMcpThreadImportInput["message"]>,
    claimed: AttachmentClaims.ClaimedAttachments,
  ) {
    // Only this server marks a message as a guest's; a peer's mark would show under a guest name.
    const message = withoutGuestAttribution(sent);
    const messageId = threadMoveUserMessageId(threadId);
    const attachments: ReadonlyArray<ChatAttachment> = claimed.attachments;
    const context = remapComposerContextAttachments(
      message.context,
      message.attachments,
      attachments,
    );
    const dispatch = threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:thread-import:${threadId}:message`),
        threadId,
        messageId,
        text: message.text,
        attachments,
        ...(context === undefined ? {} : { context }),
        modelSelection: input.modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "mcp",
      })
      .pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
        }),
        Effect.mapError((error): { readonly message: string } => error),
      );
    const runOf = threads.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.map(
        (records) => records.runs.find((run) => run.userMessageId === messageId)?.id ?? null,
      ),
      Effect.orElseSucceed(() => null),
    );
    const dispatched = yield* Effect.result(dispatch);
    if (dispatched._tag === "Success") return { runId: yield* runOf };
    // A failure can come after the message was recorded; it runs, and is not "not sent".
    const recorded = yield* threads
      .getMessagesById(threadId, [messageId])
      .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
    if (recorded.has(messageId)) return { runId: yield* runOf };
    const failure = dispatched.failure;
    yield* Effect.logWarning("thread-import.message-not-sent", { threadId, cause: failure });
    yield* sink
      .write({
        events: notSentEvents({
          threadId,
          messageId,
          ordinal: input.messages.length + 2,
          text: message.text,
          attachments,
          context,
          // A dispatch refusal names its reason as its cause; its message only names the command.
          reason:
            "cause" in failure && typeof failure.cause === "string"
              ? failure.cause
              : failure.message,
          at: yield* DateTime.now,
        }),
      })
      .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
    return { runId: null };
  });

  /** Sends the continuation prompt once; a retry replays the same command. */
  const startContinuation = (
    threadId: ThreadId,
    input: Parameters<ThreadImportService["Service"]["importThread"]>[0],
  ): Effect.Effect<RunId | null> =>
    input.continuationPrompt === undefined
      ? Effect.succeed(null)
      : threads
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:thread-import:${threadId}:continue`),
            threadId,
            messageId: threadMoveMessageId(threadId),
            // Names where the thread came from; clients draw this message as the move's divider.
            linkedSender: {
              environmentId: input.source.environmentId,
              threadId: input.source.threadId,
              title: input.title,
            },
            text: input.continuationPrompt,
            attachments: [],
            modelSelection: input.modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            // The user there may have raised the thread's modes since it was imported.
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
            }),
            Effect.flatMap(() => threads.getThreadRecords(threadId, ["runs"])),
            Effect.map(
              (records) =>
                records.runs.find((run) => run.userMessageId === threadMoveMessageId(threadId))
                  ?.id ?? null,
            ),
            // The thread already exists. Confirm the import even if its first run could not start.
            Effect.catch((cause) =>
              Effect.logWarning("thread-import.continuation-failed", { threadId, cause }).pipe(
                Effect.as(null),
              ),
            ),
          );

  return ThreadImportService.of({ importThread });
});

/** The user's message, kept in the thread where it landed, and why it did not start. */
function notSentEvents(input: {
  readonly threadId: ThreadId;
  readonly messageId: ReturnType<typeof threadMoveUserMessageId>;
  readonly ordinal: number;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context: OrchestrationMessageContext | undefined;
  readonly reason: string;
  readonly at: DateTime.Utc;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const { threadId, at } = input;
  const base = {
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const userItemId = TurnItemId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${threadId}:message`);
  const errorItemId = TurnItemId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${threadId}:not-sent`);
  const reason = input.reason.trim().slice(0, 3_000) || "It could not start here.";
  return [
    {
      id: EventId.make(`${IMPORT_EVENT_PREFIX}:message:${threadId}:message`),
      type: "message.updated",
      threadId,
      occurredAt: at,
      payload: {
        createdBy: "user",
        creationSource: "mcp",
        id: input.messageId,
        threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: input.text,
        attachments: input.attachments,
        ...(input.context === undefined ? {} : { context: input.context }),
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
    },
    {
      id: EventId.make(userItemId),
      type: "turn-item.updated",
      threadId,
      occurredAt: at,
      payload: {
        ...base,
        id: userItemId,
        ordinal: input.ordinal,
        status: "failed",
        createdBy: "user",
        creationSource: "mcp",
        type: "user_message",
        messageId: input.messageId,
        inputIntent: "turn_start",
        text: input.text,
        attachments: input.attachments,
      },
    },
    {
      id: EventId.make(errorItemId),
      type: "turn-item.updated",
      threadId,
      occurredAt: at,
      payload: {
        ...base,
        id: errorItemId,
        ordinal: input.ordinal + 1,
        status: "failed",
        type: "error",
        failure: {
          class: "validation_error",
          message: `Not sent: ${reason}`,
          code: THREAD_MOVE_MESSAGE_NOT_SENT_CODE,
          retryable: true,
        },
      },
    },
  ];
}

export const layer = Layer.effect(ThreadImportService, make);
