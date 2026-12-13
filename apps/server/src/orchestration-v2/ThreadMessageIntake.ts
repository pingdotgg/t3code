import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { appendUserInputAttachmentPaths } from "../provider/userInputAttachments.ts";
import {
  AuthProvidersManageScope,
  CommandId,
  MessageId,
  type ChatAttachment,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as BotWatchReactor from "../assistant/BotWatchReactor.ts";
import { extractedTextPath } from "../attachmentPaths.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as Orchestrator from "./Orchestrator.ts";

import * as AttachmentClaims from "./AttachmentClaims.ts";
import { isProviderSignOutPrompt } from "./CommandPolicy.ts";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

// These failures precede commitCommand; generic dispatch errors can follow commits and remain ambiguous.
function dispatchWasNotAccepted(
  error: Orchestrator.OrchestratorV2Error | ThreadManagement.ThreadManagementError,
) {
  switch (error._tag) {
    case "OrchestratorCommandRejectedError":
    case "OrchestratorThreadAlreadyExistsError":
    case "OrchestratorProjectionError":
    case "OrchestratorProviderAdapterError":
    case "OrchestratorCommandPreviouslyRejectedError":
    case "OrchestratorCommandIdConflictError":
    case "OrchestratorSubagentThreadReadOnlyError":
    case "OrchestratorThreadMovedError":
    case "OrchestratorThreadAboveModeLimitError":
    case "OrchestratorProviderSelectionBusyError":
    case "OrchestratorRuntimeModeAboveCeilingError":
    case "OrchestratorSteerBlockedByQuestionError":
    case "ThreadManagementProviderInstanceDisabledError":
    case "ThreadManagementWorktreeRestoreError":
      return true;
    default:
      return false;
  }
}
const isOrchestratorError = Schema.is(Orchestrator.OrchestratorV2Error);
const isThreadManagementError = Schema.is(ThreadManagement.ThreadManagementError);

const releaseUnusedClaims = Effect.fn("ThreadMessageIntake.releaseUnusedClaims")(function* (
  claimedPaths: ReadonlyArray<string>,
  accepted: ReadonlyArray<ChatAttachment>,
) {
  if (claimedPaths.length === 0) return;
  const config = yield* ServerConfig.ServerConfig;
  const retained = new Set(
    accepted.flatMap((attachment) => {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      return path ? [path, extractedTextPath(path)] : [];
    }),
  );
  yield* AttachmentClaims.releaseClaimedAttachments(
    claimedPaths.filter((path) => !retained.has(path)),
  );
});

/**
 * A guest message goes out with the files the guest attached, never ones a client names. They
 * are already the thread's attachments. A message no longer waiting gets none; the orchestrator
 * then refuses or replays the send.
 */
const withGuestAttachments = Effect.fn("ThreadMessageIntake.withGuestAttachments")(function* (
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
) {
  if (command.guestMessageId === undefined) return command;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { threadId } = command;
  const { thread } = yield* threads.getThreadRecords(threadId, []).pipe(
    // Record reads include deleted threads. Keep the snapshot's not-found error for them.
    Effect.filterOrFail(
      ({ thread }) => thread.deletedAt === null,
      () =>
        new Orchestrator.OrchestratorProjectionError({
          threadId,
          cause: new ProjectionStoreThreadNotFoundError({ threadId }),
        }),
    ),
    Effect.mapError(
      (cause) =>
        new AttachmentClaims.AttachmentClaimError({
          message: "Failed to read the guest message.",
          cause,
        }),
    ),
  );
  const message = thread.guestShare?.messages.find(
    (candidate) => candidate.id === command.guestMessageId && candidate.status === "pending",
  );
  return { ...command, attachments: message?.attachments ?? [] };
});

/**
 * For a caller without `providers:manage`. An edit that omits `attachments` keeps the queued
 * ones, so `/logout` signs out only when the queued message has none. The edit goes on with
 * the files read here, so an edit racing this one cannot strip them afterwards.
 */
export const withQueuedAttachmentsOnSignOutText = Effect.fn(
  "ThreadMessageIntake.withQueuedAttachmentsOnSignOutText",
)(function* (command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>) {
  if (
    command.attachments !== undefined ||
    !isProviderSignOutPrompt({ text: command.text, attachments: [] })
  ) {
    return command;
  }
  const threads = yield* ThreadManagement.ThreadManagementService;
  // A retry of an accepted edit replays its receipt, even after its run left the queue.
  if (yield* threads.hasReceipt(command.commandId)) return command;
  const { runs } = yield* threads.getThreadRecords(command.threadId, ["runs"], {
    runIds: [command.runId],
  });
  const queuedRun = runs.find((run) => run.id === command.runId && run.status === "queued");
  const attachments =
    queuedRun === undefined
      ? []
      : ((yield* threads.getMessagesById(command.threadId, [queuedRun.userMessageId])).get(
          queuedRun.userMessageId,
        )?.attachments ?? []);
  if (attachments.length === 0) return yield* rpcAuthorizationError(AuthProvidersManageScope);
  return { ...command, attachments };
});

/**
 * `sender.managesProviders` is whether the caller holds `providers:manage`. RPC authorization
 * has already checked every command whose payload shows a provider sign-out; a queued edit
 * that keeps its attachments is the one case decided here.
 */
export const dispatchCommand = Effect.fn("ThreadMessageIntake.dispatchCommand")(function* (
  incoming: OrchestrationV2Command,
  sender: { readonly managesProviders: boolean },
) {
  const command =
    incoming.type === "message.dispatch"
      ? yield* withGuestAttachments(incoming)
      : incoming.type === "queued-run.edit" && !sender.managesProviders
        ? yield* withQueuedAttachmentsOnSignOutText(incoming)
        : incoming;
  const threads = yield* ThreadManagement.ThreadManagementService;
  if (command.type === "runtime-request.respond" && command.attachmentsByQuestionId) {
    const config = yield* ServerConfig.ServerConfig;
    const incomingByQuestionId = command.attachmentsByQuestionId;
    yield* AttachmentClaims.validateAttachmentLimits(Object.values(incomingByQuestionId).flat());
    const claimedPaths: string[] = [];
    const prepared = yield* Effect.gen(function* () {
      const attachmentsByQuestionId: import("@t3tools/contracts").UserInputAttachments = {};
      for (const [questionId, attachments] of Object.entries(incomingByQuestionId)) {
        const claimed = yield* AttachmentClaims.claimPendingAttachments({
          threadId: command.threadId,
          attachments,
        });
        claimedPaths.push(...claimed.claimedPaths);
        Object.defineProperty(attachmentsByQuestionId, questionId, {
          value: claimed.attachments,
          enumerable: true,
        });
      }
      // An answer by message carries its files as message attachments, not paths in its text.
      const { runtimeRequests } = yield* threads
        .getThreadRecords(command.threadId, ["runtimeRequests"], {
          runtimeRequestStatuses: ["pending"],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new AttachmentClaims.AttachmentClaimError({
                message: "Failed to read the question.",
                cause,
              }),
          ),
        );
      const answersByMessage =
        runtimeRequests.find((request) => request.id === command.requestId)?.responseCapability
          .type === "message";
      const answers = answersByMessage
        ? (command.answers ?? {})
        : yield* appendUserInputAttachmentPaths({
            answers: command.answers ?? {},
            attachmentsByQuestionId,
            attachmentsDir: config.attachmentsDir,
          }).pipe(
            Effect.mapError(
              (cause) => new AttachmentClaims.AttachmentClaimError({ message: cause.issue }),
            ),
          );
      return { answers, attachmentsByQuestionId };
    }).pipe(Effect.onError(() => AttachmentClaims.releaseClaimedAttachments(claimedPaths)));
    return yield* threads
      .dispatch({
        ...command,
        answers: prepared.answers,
        attachmentsByQuestionId: prepared.attachmentsByQuestionId,
      })
      .pipe(
        Effect.tap((result) => {
          // Replayed receipts refer to the first answer; release this attempt's unused copies only with a resolved item.
          // Missing questionAnswer means no accepted attachments; missing resolution leaves delivery ambiguous.
          const answeredItems = result.storedEvents.flatMap(({ event }) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_input_request" &&
            event.payload.requestId === command.requestId
              ? [event.payload]
              : [],
          );
          return answeredItems.length > 0
            ? releaseUnusedClaims(
                claimedPaths,
                answeredItems.flatMap((item) =>
                  item.questionAnswer === undefined
                    ? []
                    : Object.values(item.questionAnswer.attachmentsByQuestionId).flat(),
                ),
              )
            : Effect.void;
        }),
        Effect.tapError((error) =>
          dispatchWasNotAccepted(error)
            ? AttachmentClaims.releaseClaimedAttachments(claimedPaths)
            : Effect.void,
        ),
      );
  }
  if (
    command.type !== "message.dispatch" &&
    (command.type !== "queued-run.edit" || command.attachments === undefined)
  )
    return yield* threads.dispatch(command);
  // An accepted edit's retry replays its receipt even if a later cleanup removed its files.
  if (command.type === "queued-run.edit" && !(yield* threads.hasReceipt(command.commandId))) {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    // A stale view can keep a file that another client's edit dropped and deleted.
    for (const attachment of command.attachments ?? []) {
      if (AttachmentClaims.attachmentIsPendingUpload(attachment)) continue;
      const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      if (
        path !== null &&
        !(yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false)))
      ) {
        return yield* new AttachmentClaims.AttachmentClaimError({
          message: `Attachment '${attachment.name}' cannot be sent: attachment not found.`,
        });
      }
    }
  }
  if (
    command.type === "message.dispatch" &&
    command.createdBy === "user" &&
    command.notification === undefined &&
    command.guestMessageId === undefined &&
    command.dispatchMode?.type !== "defer_start"
  ) {
    const botWatchReactor = yield* Effect.serviceOption(BotWatchReactor.BotWatchReactor);
    if (Option.isSome(botWatchReactor)) {
      const attachmentContext = yield* Effect.context<
        FileSystem.FileSystem | ServerConfig.ServerConfig | DocumentText.DocumentText
      >();
      const routed = yield* botWatchReactor.value.routeLeadingMention({
        commandId: command.commandId,
        messageId: command.messageId,
        threadId: command.threadId,
        text: command.text,
        ...(command.context !== undefined ? { context: command.context } : {}),
        hasExistingReceipt: () =>
          threads.hasReceipt(command.commandId).pipe(Effect.orElseSucceed(() => false)),
        ...(command.attachments !== undefined && command.attachments.length > 0
          ? {
              prepareAttachments: (botThreadId) =>
                AttachmentClaims.claimPendingAttachments({
                  threadId: botThreadId,
                  attachments: command.attachments ?? [],
                }).pipe(
                  Effect.map((claimed) => ({
                    attachments: claimed.attachments,
                    ...(command.context !== undefined
                      ? {
                          context: remapComposerContextAttachments(
                            command.context,
                            command.attachments ?? [],
                            claimed.attachments,
                          ),
                        }
                      : {}),
                    releaseOnFailure: (error: Orchestrator.OrchestratorV2Error) =>
                      dispatchWasNotAccepted(error)
                        ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths).pipe(
                            Effect.provide(attachmentContext),
                          )
                        : Effect.void,
                  })),
                  Effect.provide(attachmentContext),
                ),
            }
          : {}),
      });
      if (routed !== null) return routed;
    }
  }
  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: command.threadId,
    attachments: command.attachments ?? [],
  });
  return yield* threads
    .dispatch({
      ...command,
      attachments: claimed.attachments,
      ...(command.context
        ? {
            context: remapComposerContextAttachments(
              command.context,
              command.attachments ?? [],
              claimed.attachments,
            ),
          }
        : {}),
    })
    .pipe(
      Effect.tap((result) =>
        releaseUnusedClaims(
          claimed.claimedPaths,
          result.storedEvents.flatMap(({ event }) =>
            event.type === "message.updated" ? event.payload.attachments : [],
          ),
        ),
      ),
      Effect.tapError((error) =>
        dispatchWasNotAccepted(error)
          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
          : Effect.void,
      ),
    );
});

export const sendToThread = Effect.fn("ThreadMessageIntake.sendToThread")(function* (
  input: ThreadManagement.ThreadManagementSendInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const claimed = yield* AttachmentClaims.claimPendingAttachments(input);
  return yield* threads.sendToThread({ ...input, attachments: claimed.attachments }).pipe(
    Effect.tap((result) => releaseUnusedClaims(claimed.claimedPaths, result.message.attachments)),
    Effect.tapError((error) =>
      dispatchWasNotAccepted(error)
        ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
        : Effect.void,
    ),
  );
});

export const launchThread = Effect.fn("ThreadMessageIntake.launchThread")(function* (
  input: ThreadLaunch.ThreadLaunchInput,
) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  yield* AttachmentClaims.validateAttachmentLimits(input.initialMessage?.attachments ?? []);
  if (
    input.createdBy === "user" &&
    input.initialMessage !== undefined &&
    input.initialMessage.scheduledTaskId === undefined &&
    input.initialMessage.senderThreadId === undefined &&
    input.delegatedFrom === undefined &&
    input.workflowRun === undefined
  ) {
    const botWatchReactor = yield* Effect.serviceOption(BotWatchReactor.BotWatchReactor);
    if (
      Option.isSome(botWatchReactor) &&
      (yield* botWatchReactor.value.isLeadingMention({
        threadId: input.threadId,
        text: input.initialMessage.text,
        context: input.initialMessage.context,
      }))
    ) {
      const { initialMessage, ...launchWithoutMessage } = input;
      const launched = yield* launches.launch(launchWithoutMessage);
      const attachmentContext = yield* Effect.context<
        FileSystem.FileSystem | ServerConfig.ServerConfig | DocumentText.DocumentText
      >();
      const threadsOpt = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
      const messageCommandId = CommandId.make(`${input.commandId}:initial-message`);
      const messageId =
        initialMessage.messageId ??
        MessageId.make(`message:launch-bot-mention:${String(input.commandId)}`);
      const routed = yield* botWatchReactor.value
        .routeLeadingMention({
          commandId: messageCommandId,
          messageId,
          threadId: launched.threadId,
          text: initialMessage.text,
          ...(initialMessage.context !== undefined ? { context: initialMessage.context } : {}),
          ...(Option.isSome(threadsOpt)
            ? {
                hasExistingReceipt: () =>
                  threadsOpt.value
                    .hasReceipt(messageCommandId)
                    .pipe(Effect.orElseSucceed(() => false)),
              }
            : {}),
          ...(initialMessage.attachments.length > 0
            ? {
                prepareAttachments: (botThreadId) =>
                  AttachmentClaims.claimPendingAttachments({
                    threadId: botThreadId,
                    attachments: initialMessage.attachments,
                  }).pipe(
                    Effect.map((claimed) => ({
                      attachments: claimed.attachments,
                      ...(initialMessage.context !== undefined
                        ? {
                            context: remapComposerContextAttachments(
                              initialMessage.context,
                              initialMessage.attachments,
                              claimed.attachments,
                            ),
                          }
                        : {}),
                      releaseOnFailure: (error: Orchestrator.OrchestratorV2Error) =>
                        dispatchWasNotAccepted(error)
                          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths).pipe(
                              Effect.provide(attachmentContext),
                            )
                          : Effect.void,
                    })),
                    Effect.provide(attachmentContext),
                  ),
              }
            : {}),
        })
        .pipe(
          Effect.catchIf(
            (error): error is Orchestrator.OrchestratorV2Error =>
              error._tag !== "AttachmentClaimError",
            (cause) =>
              Effect.fail(
                new ThreadLaunch.ThreadLaunchError({
                  operation: "dispatch-message",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  threadId: launched.threadId,
                  cause,
                }),
              ),
          ),
        );
      if (routed !== null) {
        const projection = Option.isSome(threadsOpt)
          ? yield* threadsOpt.value
              .getThreadProjection(launched.threadId)
              .pipe(Effect.orElseSucceed(() => launched.projection))
          : launched.projection;
        return {
          ...launched,
          projection,
          sequence: routed.sequence,
        };
      }
      // If Bot became unavailable mid-flight, continue launching the initial message on the thread.
      if (Option.isSome(threadsOpt)) {
        const dispatched = yield* dispatchCommand(
          {
            type: "message.dispatch",
            commandId: messageCommandId,
            threadId: launched.threadId,
            messageId,
            text: initialMessage.text,
            attachments: initialMessage.attachments,
            ...(initialMessage.context !== undefined ? { context: initialMessage.context } : {}),
            modelSelection: input.modelSelection,
            dispatchMode: { type: "queue_after_active" },
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          },
          { managesProviders: false },
        ).pipe(
          Effect.provideService(ThreadManagement.ThreadManagementService, threadsOpt.value),
          Effect.catchIf(
            (error): error is Exclude<typeof error, AttachmentClaims.AttachmentClaimError> =>
              error._tag !== "AttachmentClaimError",
            (cause) =>
              Effect.fail(
                new ThreadLaunch.ThreadLaunchError({
                  operation: "dispatch-message",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  threadId: launched.threadId,
                  cause,
                }),
              ),
          ),
        );
        const projection = yield* threadsOpt.value
          .getThreadProjection(launched.threadId)
          .pipe(Effect.orElseSucceed(() => launched.projection));
        return {
          ...launched,
          projection,
          sequence: dispatched.sequence,
        };
      }
    }
  }
  if (!input.initialMessage?.attachments.some(AttachmentClaims.attachmentIsPendingUpload)) {
    return yield* launches.launch(input);
  }
  if (input.threadId === undefined) {
    return yield* new AttachmentClaims.AttachmentClaimError({
      message: "Uploaded attachments need a thread id at launch.",
    });
  }
  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: input.threadId,
    attachments: input.initialMessage.attachments,
  });
  return yield* launches
    .launch({
      ...input,
      initialMessage: {
        ...input.initialMessage,
        attachments: claimed.attachments,
        ...(input.initialMessage.context
          ? {
              context: remapComposerContextAttachments(
                input.initialMessage.context,
                input.initialMessage.attachments,
                claimed.attachments,
              ),
            }
          : {}),
      },
    })
    .pipe(
      Effect.tap((result) =>
        releaseUnusedClaims(
          claimed.claimedPaths,
          result.projection.messages.flatMap((message) => message.attachments),
        ),
      ),
      Effect.tapError((error) => {
        if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
          return AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths);
        }
        // Project/receipt reads precede dispatch; create-thread errors can wrap post-message reads and prove nothing alone.
        const notAccepted =
          error.operation === "resolve-project" ||
          error.operation === "read-receipt" ||
          ((error.operation === "create-thread" || error.operation === "dispatch-message") &&
            (isOrchestratorError(error.cause) || isThreadManagementError(error.cause)) &&
            // Projection errors under create-thread can occur after the message commit.
            (error.operation !== "create-thread" ||
              error.cause._tag !== "OrchestratorProjectionError") &&
            dispatchWasNotAccepted(error.cause));
        return notAccepted
          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
          : Effect.void;
      }),
    );
});
