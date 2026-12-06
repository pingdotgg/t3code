import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { appendUserInputAttachmentPaths } from "../provider/userInputAttachments.ts";
import {
  AuthProvidersManageScope,
  type ChatAttachment,
  type CommandId,
  type OrchestrationV2Command,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "./Orchestrator.ts";

import * as AttachmentClaims from "./AttachmentClaims.ts";
import { isProviderSignOutPrompt } from "./CommandPolicy.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

// Failures that precede commitCommand and never rely on a competing receipt fallback.
// OrchestratorDispatchError and OrchestratorCommandRejectedError stay unresolved until
// verified against a stored thread rejection receipt.
function knownRefusalBeforeCommit(error: unknown): boolean {
  if (!isOrchestratorError(error) && !isThreadManagementError(error)) return false;
  switch (error._tag) {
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
    case "ThreadManagementProviderInstanceDisabledError":
    case "ThreadManagementWorktreeRestoreError":
      return true;
    default:
      return false;
  }
}
const isOrchestratorError = Schema.is(Orchestrator.OrchestratorV2Error);
const isThreadManagementError = Schema.is(ThreadManagement.ThreadManagementError);

type ClaimedDispatchState =
  | { readonly kind: "before-dispatch" }
  | {
      readonly kind: "in-flight";
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
      readonly commandType: OrchestrationV2Command["type"];
    }
  | { readonly kind: "accepted" };

const withClaimedAttachmentGuard = Effect.fn("ThreadMessageIntake.withClaimedAttachmentGuard")(
  function* <A, E, R>(
    claimedPaths: ReadonlyArray<string>,
    run: (
      wrapFileDispatch: ThreadManagement.ThreadManagementFileDispatchWrapper,
    ) => Effect.Effect<A, E, R>,
  ) {
    const threads = yield* ThreadManagement.ThreadManagementService;
    let state: ClaimedDispatchState = { kind: "before-dispatch" };
    const wrapFileDispatch: ThreadManagement.ThreadManagementFileDispatchWrapper = (
      command,
      dispatch,
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          state = {
            kind: "in-flight",
            commandId: command.commandId,
            threadId: command.threadId,
            commandType: command.type,
          };
          return restore(
            dispatch.pipe(Effect.provideService(ThreadManagement.FileDispatchTracker, undefined)),
          ).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (Exit.isSuccess(exit)) {
                  state =
                    exit.value.replayed === true
                      ? { kind: "before-dispatch" }
                      : { kind: "accepted" };
                } else {
                  const failure = Cause.findErrorOption(exit.cause);
                  if (Option.isSome(failure) && knownRefusalBeforeCommit(failure.value)) {
                    state = { kind: "before-dispatch" };
                  }
                }
              }),
            ),
          );
        }),
      );
    const releaseOnFailure = Effect.suspend(() => {
      if (claimedPaths.length === 0 || state.kind === "accepted") return Effect.void;
      if (state.kind === "before-dispatch") {
        return AttachmentClaims.releaseClaimedAttachments(claimedPaths);
      }
      const pending = state;
      return threads
        .isCommandRejected({
          commandId: pending.commandId,
          threadId: pending.threadId,
          commandType: pending.commandType,
        })
        .pipe(
          Effect.catchCause(() => Effect.succeed(false)),
          Effect.flatMap((rejected) =>
            rejected ? AttachmentClaims.releaseClaimedAttachments(claimedPaths) : Effect.void,
          ),
        );
    });
    return yield* run(wrapFileDispatch).pipe(
      Effect.provideService(ThreadManagement.FileDispatchTracker, wrapFileDispatch),
      Effect.onError(() => releaseOnFailure),
    );
  },
);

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
      return path ? [path, `${path}.txt`] : [];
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
  // Only the thread record is needed; the window keeps the read small.
  const { projection } = yield* threads
    .getThreadSnapshotWindow(command.threadId, { rowLimit: 1 })
    .pipe(
      Effect.mapError(
        (cause) =>
          new AttachmentClaims.AttachmentClaimError({
            message: "Failed to read the guest message.",
            cause,
          }),
      ),
    );
  const message = projection.thread.guestShare?.messages.find(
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
        for (const claimedPath of claimed.claimedPaths) {
          claimedPaths.push(claimedPath);
        }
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
    return yield* withClaimedAttachmentGuard(claimedPaths, (wrapFileDispatch) =>
      wrapFileDispatch(
        {
          commandId: command.commandId,
          threadId: command.threadId,
          type: command.type,
        },
        threads.dispatch({
          ...command,
          answers: prepared.answers,
          attachmentsByQuestionId: prepared.attachmentsByQuestionId,
        }),
      ).pipe(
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
  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: command.threadId,
    attachments: command.attachments ?? [],
  });
  return yield* withClaimedAttachmentGuard(claimed.claimedPaths, (wrapFileDispatch) =>
    wrapFileDispatch(
      {
        commandId: command.commandId,
        threadId: command.threadId,
        type: command.type,
      },
      threads.dispatch({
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
      }),
    ).pipe(
      Effect.tap((result) =>
        releaseUnusedClaims(
          claimed.claimedPaths,
          result.storedEvents.flatMap(({ event }) =>
            event.type === "message.updated" ? event.payload.attachments : [],
          ),
        ),
      ),
    ),
  );
});

export const sendToThread = Effect.fn("ThreadMessageIntake.sendToThread")(function* (
  input: ThreadManagement.ThreadManagementSendInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const claimed = yield* AttachmentClaims.claimPendingAttachments(input);
  return yield* withClaimedAttachmentGuard(claimed.claimedPaths, () =>
    threads
      .sendToThread({ ...input, attachments: claimed.attachments })
      .pipe(
        Effect.tap((result) =>
          releaseUnusedClaims(claimed.claimedPaths, result.message.attachments),
        ),
      ),
  );
});

export const launchThread = Effect.fn("ThreadMessageIntake.launchThread")(function* (
  input: ThreadLaunch.ThreadLaunchInput,
) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  yield* AttachmentClaims.validateAttachmentLimits(input.initialMessage?.attachments ?? []);
  const initialMessage = input.initialMessage;
  if (!initialMessage?.attachments.some(AttachmentClaims.attachmentIsPendingUpload)) {
    return yield* launches.launch(input);
  }
  if (input.threadId === undefined) {
    return yield* new AttachmentClaims.AttachmentClaimError({
      message: "Uploaded attachments need a thread id at launch.",
    });
  }
  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: input.threadId,
    attachments: initialMessage.attachments,
  });
  return yield* withClaimedAttachmentGuard(claimed.claimedPaths, () =>
    launches
      .launch({
        ...input,
        initialMessage: {
          ...initialMessage,
          attachments: claimed.attachments,
          ...(initialMessage.context
            ? {
                context: remapComposerContextAttachments(
                  initialMessage.context,
                  initialMessage.attachments,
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
      ),
  );
});
