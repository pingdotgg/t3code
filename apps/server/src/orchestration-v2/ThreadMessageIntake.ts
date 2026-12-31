import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { appendUserInputAttachmentPaths } from "../provider/userInputAttachments.ts";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { CommandId, type ProjectId, type ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  IDLE_COMPACTION_TEXT,
  isCompactionCommandMessage,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { resolveIdleCompaction } from "@t3tools/contracts/settings";
import { COMPACTION_ACCOUNT_SWITCH_MIN_TOKENS } from "@t3tools/shared/claudeCompaction";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  placementAdmission,
  placementProfileOfTags,
  placementReturnTarget,
  placementSelectionOutOfUsage,
  sameEntry,
} from "@t3tools/shared/placement";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { extractedTextPath } from "../attachmentPaths.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import {
  decideProfile,
  PlacementBookRef,
  placementLimitedUntil,
} from "../placement/PlacementBook.ts";
import {
  noPlacementCapacity,
  placementTagCommands,
  resolvePlacementPick,
  pickLeavesProfile,
  staysInProfile,
} from "../placement/placementPick.ts";
import { placementSwitchCompactionMessageId } from "../placement/placementMessages.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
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
 * For a thread tagged `placement:<id>`: the account its next turn should run on. The send's
 * account (an explicit pick inside the profile, else the thread's) stays until it must be left,
 * or, for the thread's own account after `idleMs` without a run, until the profile's pick ranks
 * above it again (`placementReturnTarget`).
 */
const placementSelection = Effect.fn("ThreadMessageIntake.placementSelection")(function* (input: {
  readonly profileId: string | null;
  readonly current: ModelSelection;
  readonly requested: ModelSelection | undefined;
  readonly projectId: ProjectId;
  readonly idleMs: number;
}) {
  const none = { inProfile: false, selection: null, error: null } as const;
  if (input.profileId === null) return none;
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.orElseSucceed(() => null),
  );
  if (settings === null || settings.placementProfiles[input.profileId] === undefined) return none;
  const providers = yield* ProviderRegistry.ProviderRegistry.pipe(
    Effect.flatMap((registry) => registry.getProviders),
  );
  const book = yield* PlacementBookRef;
  const decision = decideProfile(book, {
    profileId: input.profileId,
    settings,
    providers,
    now: DateTime.toEpochMillis(yield* DateTime.now),
    projectId: input.projectId,
  });
  const ownAccount = input.requested === undefined || sameEntry(input.requested, input.current);
  if (decision === null) return none;
  const selection =
    (ownAccount ? placementReturnTarget(decision, input.current, input.idleMs)?.to : null) ??
    placementAdmission(decision, input.requested ?? input.current);
  return {
    inProfile: true,
    selection,
    error: selection === null ? noPlacementCapacity(decision.label) : null,
  } as const;
});

const BUSY_RUN_STATUSES: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
];

/**
 * Whether a send that placement moves off `from` should compact there first. The new account
 * cannot read `from`'s prompt cache, so an idle thread with a large context compacts while that
 * cache is warm, as a live run does at its handover (PlacementWorker).
 */
const compactsBeforePlacementSwitch = Effect.fn(
  "ThreadMessageIntake.compactsBeforePlacementSwitch",
)(function* (input: {
  readonly command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
  readonly from: ModelSelection;
  readonly providerThreadId: ProviderThreadId | null;
}) {
  const { command, from } = input;
  if (input.providerThreadId === null || isCompactionCommandMessage({ role: "user", ...command })) {
    return false;
  }
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
  );
  if (resolveIdleCompaction(settings, from.instanceId) === "off") return false;
  const threads = yield* ThreadManagement.ThreadManagementService;
  // A retried send replays its receipt and must not compact again.
  if (yield* threads.hasReceipt(command.commandId)) return false;
  const providers = yield* ProviderRegistry.ProviderRegistry.pipe(
    Effect.flatMap((registry) => registry.getProviders),
  );
  const provider = providers.find((entry) => entry.instanceId === from.instanceId);
  if (!provider?.slashCommands.some((slash) => slash.name === "compact")) return false;
  const book = yield* PlacementBookRef;
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  if (
    placementLimitedUntil(book, from, now) !== null ||
    placementSelectionOutOfUsage(from, providers, book.sources, now)
  ) {
    return false;
  }
  const { runs, providerTurns } = yield* threads.getThreadRecords(
    command.threadId,
    ["runs", "providerTurns"],
    {
      runStatuses: BUSY_RUN_STATUSES,
      includeLatestExecutedRun: true,
      providerTurnThreadIds: [input.providerThreadId],
      latestProviderTurnUsageOnly: true,
    },
  );
  // A busy thread moves at the worker's handover, which compacts behind the live run.
  if (runs.some((run) => BUSY_RUN_STATUSES.includes(run.status))) return false;
  const latest = latestExecutedRun(runs);
  if (latest?.status !== "completed" || latest.providerThreadId !== input.providerThreadId) {
    return false;
  }
  const usedTokens = providerTurns.find((turn) => turn.tokenUsage !== undefined)?.tokenUsage
    ?.usedTokens;
  if ((usedTokens ?? 0) < COMPACTION_ACCOUNT_SWITCH_MIN_TOKENS) return false;
  const latestMessage = (yield* threads.getMessagesById(command.threadId, [
    latest.userMessageId,
  ])).get(latest.userMessageId);
  return latestMessage !== undefined && !isCompactionCommandMessage(latestMessage);
});

const dispatchPlacementSwitchCompaction = Effect.fn(
  "ThreadMessageIntake.dispatchPlacementSwitchCompaction",
)(function* (
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
  from: ModelSelection,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  return yield* threads
    .dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`${command.commandId}:placement-switch-compact`),
      messageId: placementSwitchCompactionMessageId(command.commandId),
      threadId: command.threadId,
      modelSelection: from,
      text: IDLE_COMPACTION_TEXT,
      attachments: [],
      idleCompaction: "onReturn",
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "server",
    })
    .pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("placement.switch-compaction-failed", {
          threadId: command.threadId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
});

/** A send in a placement profile runs on the account the profile picks now. */
const withPlacementAccount = Effect.fn("ThreadMessageIntake.withPlacementAccount")(function* (
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
) {
  // Steering stays on the active run's account; server continuations validate their own.
  if (
    command.dispatchMode.type === "steer_active" ||
    command.dispatchMode.type === "restart_active" ||
    command.manualContinuationOfRunId !== undefined ||
    command.usageLimitContinuationOfRunId !== undefined ||
    command.restartContinuationOfRunId !== undefined
  ) {
    return { command };
  }
  const current = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.orElseSucceed(() => null),
  );
  if (current === null || Object.keys(current.placementProfiles).length === 0) {
    return { command };
  }
  const threads = yield* ThreadManagement.ThreadManagementService;
  const records = yield* threads
    .getThreadRecords(command.threadId, [])
    .pipe(Effect.orElseSucceed(() => null));
  if (records === null) return { command };
  const { thread } = records;
  const selection = command.modelSelection ?? thread.modelSelection;
  const profileId = placementProfileOfTags(thread.tags);
  // Only a profile thread needs to know how long it has been idle.
  const shell =
    profileId === null
      ? null
      : yield* threads.getThreadShell(command.threadId).pipe(Effect.orElseSucceed(() => null));
  const lastActive = shell?.latestRunCompletedAt ?? shell?.updatedAt ?? thread.updatedAt;
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const placed = yield* placementSelection({
    profileId,
    current: thread.modelSelection,
    requested: command.modelSelection,
    projectId: thread.projectId,
    // Unknown: treat the thread as active, so it keeps its account.
    idleMs: lastActive === undefined ? 0 : now - DateTime.toEpochMillis(lastActive),
  });
  if (placed.error !== null) {
    if (yield* threads.hasReceipt(command.commandId)) return { command };
    return yield* placed.error;
  }
  if (!placed.inProfile) return { command };
  const next = placed.selection ?? selection;
  // Clients send the composer's model with every message. In a profile thread that is the
  // thread's own account, and a copy of it would pin a queued message there: when placement
  // moves the thread before the message starts, it would still run on the account left.
  if (command.modelSelection !== undefined && modelSelectionsEqual(next, thread.modelSelection)) {
    const { modelSelection: _ownAccount, ...followsThread } = command;
    return { command: followsThread };
  }
  const compactOn =
    !sameEntry(next, thread.modelSelection) &&
    (yield* compactsBeforePlacementSwitch({
      command,
      from: thread.modelSelection,
      providerThreadId: thread.activeProviderThreadId,
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("placement.switch-compaction-check-failed", {
          threadId: command.threadId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    ))
      ? thread.modelSelection
      : undefined;
  return {
    compactOn,
    command: next === selection ? command : { ...command, modelSelection: next },
  };
});

/**
 * `sender.managesProviders` is whether the caller holds `providers:manage`. RPC authorization
 * has already checked every command whose payload shows a provider sign-out; a queued edit
 * that keeps its attachments is the one case decided here.
 */
/**
 * A pick of the placement provider becomes the account its profile chooses, and the thread
 * joins that profile; an account outside the thread's profile takes it out of the profile.
 * Tag changes on an existing thread land before the command, so the send sees them; a new
 * thread is tagged once it exists.
 */
const withPlacementPick = Effect.fn("ThreadMessageIntake.withPlacementPick")(function* (
  command: OrchestrationV2Command,
) {
  const none = { command, after: Effect.void, blockedProfile: null };
  if (command.type === "thread.create") {
    const picked = yield* resolvePlacementPick({
      selection: command.modelSelection,
      projectId: command.projectId,
    });
    if (picked === null) return none;
    if (picked.selection === null) return { ...none, blockedProfile: picked.profileId };
    const threads = yield* ThreadManagement.ThreadManagementService;
    return {
      command: { ...command, modelSelection: picked.selection },
      blockedProfile: null,
      after: Effect.forEach(
        placementTagCommands({
          threadId: command.threadId,
          tags: [],
          profileId: picked.profileId,
          commandId: command.commandId,
        }),
        (tag) => threads.dispatch(tag),
        { discard: true },
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("placement.tag-failed", { threadId: command.threadId, cause }),
        ),
      ),
    };
  }
  if (command.type !== "message.dispatch" && command.type !== "thread.model-selection.set") {
    return none;
  }
  const requested = command.modelSelection;
  if (requested === undefined) return none;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const records = yield* threads
    .getThreadRecords(command.threadId, [])
    .pipe(Effect.orElseSucceed(() => null));
  if (records === null) return none;
  const { thread } = records;
  const tags = thread.tags ?? [];
  const profileId = placementProfileOfTags(tags);
  const picked = yield* resolvePlacementPick({
    selection: requested,
    projectId: thread.projectId,
    current: thread.modelSelection,
  });
  if (picked !== null && picked.selection === null)
    return { ...none, blockedProfile: picked.profileId };
  const nextProfile =
    picked !== null
      ? picked.profileId
      : pickLeavesProfile(command.type, requested, thread.modelSelection)
        ? null
        : profileId !== null && !(yield* staysInProfile(profileId, requested))
          ? null
          : profileId;
  yield* Effect.forEach(
    placementTagCommands({
      threadId: thread.id,
      tags,
      profileId: nextProfile,
      commandId: command.commandId,
    }),
    (tag) => threads.dispatch(tag),
    { discard: true },
  );
  return {
    command: picked?.selection ? { ...command, modelSelection: picked.selection } : command,
    after: Effect.void,
    blockedProfile: null,
  };
});

const dispatchPrepared = Effect.fn("ThreadMessageIntake.dispatchPrepared")(function* (
  incoming: OrchestrationV2Command,
  sender: { readonly managesProviders: boolean },
) {
  const prepared =
    incoming.type === "message.dispatch"
      ? yield* withPlacementAccount(yield* withGuestAttachments(incoming))
      : {
          command:
            incoming.type === "queued-run.edit" && !sender.managesProviders
              ? yield* withQueuedAttachmentsOnSignOutText(incoming)
              : incoming,
          compactOn: undefined,
        };
  const { command } = prepared;
  const threads = yield* ThreadManagement.ThreadManagementService;
  if (command.type === "runtime-request.respond" && command.attachmentsByQuestionId) {
    const config = yield* ServerConfig.ServerConfig;
    const incomingByQuestionId = command.attachmentsByQuestionId;
    yield* AttachmentClaims.validateAttachmentLimits(Object.values(incomingByQuestionId).flat());
    const claimedPaths: string[] = [];
    const prepared = yield* Effect.gen(function* () {
      const attachmentsByQuestionId: import("@t3tools/contracts/providerPolicy").UserInputAttachments =
        {};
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
  if (command.type === "queued-run.edit") {
    if (yield* threads.hasReceipt(command.commandId)) {
      return yield* threads.dispatch(command);
    }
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
  // Register cleanup as the claim completes. A live confirmation may cancel a
  // retry before dispatch starts, or while it waits for the thread lock.
  const claim = yield* Effect.acquireRelease(
    AttachmentClaims.claimPendingAttachments({
      threadId: command.threadId,
      attachments: command.attachments ?? [],
    }),
    (claimed, exit) => {
      if (!Exit.hasInterrupts(exit) || claimed.claimedPaths.length === 0) return Effect.void;
      // The stored message decides, not the receipt: a failed read must keep the files.
      return Effect.gen(function* () {
        const messageId =
          command.type === "message.dispatch"
            ? command.messageId
            : (yield* threads.getThreadRecords(command.threadId, ["runs"], {
                runIds: [command.runId],
              })).runs[0]?.userMessageId;
        const stored =
          messageId === undefined
            ? undefined
            : (yield* threads.getMessagesById(command.threadId, [messageId])).get(messageId);
        yield* releaseUnusedClaims(claimed.claimedPaths, stored?.attachments ?? []);
      }).pipe(Effect.ignore({ log: "Warn" }));
    },
    { interruptible: true },
  ).pipe(Effect.result);
  if (claim._tag === "Failure") {
    // A retry can lose access to the upload after the first send or edit committed its own copy.
    if (yield* threads.hasReceipt(command.commandId)) {
      return yield* threads.dispatch(command);
    }
    return yield* claim.failure;
  }
  const claimed = claim.success;
  // The message waits behind the compaction, since steering into it is rejected.
  const queuesBehindCompaction =
    command.type === "message.dispatch" &&
    prepared.compactOn !== undefined &&
    (yield* dispatchPlacementSwitchCompaction(command, prepared.compactOn));
  return yield* threads
    .dispatch({
      ...command,
      ...(queuesBehindCompaction ? { dispatchMode: { type: "queue_after_active" as const } } : {}),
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
}, Effect.scoped);

class AttachmentSendConflictError extends Schema.TaggedError<AttachmentSendConflictError>()(
  "AttachmentSendConflictError",
  {},
) {
  override get message(): string {
    return "This clientRequestId was already used for another send. Use a new key for a new message.";
  }
}

export const dispatchCommand = Effect.fn("ThreadMessageIntake.dispatchCommand")(function* (
  incoming: OrchestrationV2Command,
  sender: { readonly managesProviders: boolean },
) {
  const picked = yield* withPlacementPick(incoming).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("placement.pick-failed", { commandId: incoming.commandId, cause }).pipe(
        Effect.as({ command: incoming, after: Effect.void, blockedProfile: null }),
      ),
    ),
  );
  if (picked.blockedProfile !== null) return yield* noPlacementCapacity(picked.blockedProfile);
  const result = yield* dispatchPrepared(picked.command, sender);
  yield* picked.after;
  return result;
});

const sendToThread = Effect.fn("ThreadMessageIntake.sendToThread")(function* (
  input: ThreadManagement.ThreadManagementSendInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const claim = yield* AttachmentClaims.claimPendingAttachments(input).pipe(Effect.result);
  if (claim._tag === "Failure") {
    // A rejected send's retry replays its rejection even after the upload is gone.
    if (yield* threads.hasReceipt(input.commandId)) return yield* threads.sendToThread(input);
    return yield* claim.failure;
  }
  const claimed = claim.success;
  return yield* threads.sendToThread({ ...input, attachments: claimed.attachments }).pipe(
    Effect.tap((result) => releaseUnusedClaims(claimed.claimedPaths, result.message.attachments)),
    Effect.tapError((error) =>
      dispatchWasNotAccepted(error)
        ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
        : Effect.void,
    ),
  );
});

export const makeAttachmentSender = Effect.gen(function* () {
  const sends = yield* KeyedLock.make<CommandId>();
  return Effect.fn("ThreadMessageIntake.sendAttachments")(function* ({
    retryable,
    ...input
  }: ThreadManagement.ThreadManagementSendInput & { readonly retryable: boolean }) {
    if (!retryable) return yield* sendToThread(input);
    // Claims happen before dispatch takes the thread lock. Only the first call needs the pending files.
    return yield* sends.withLock(
      input.commandId,
      Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        if (!(yield* threads.hasAcceptedReceipt(input.commandId)))
          return yield* sendToThread(input);
        const { runs } = yield* threads.getProjectThreadRecords(input, ["runs"], {
          runForMessageId: input.messageId,
        });
        const run = runs[0];
        if (run === undefined) return yield* new AttachmentSendConflictError();
        return { run };
      }),
    );
  });
});

export const launchThread = Effect.fn("ThreadMessageIntake.launchThread")(function* (
  input: ThreadLaunch.ThreadLaunchInput,
) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  yield* AttachmentClaims.validateAttachmentLimits(input.initialMessage?.attachments ?? []);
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
        // No account could take the launch: nothing was dispatched.
        if (
          error._tag === "ThreadManagementProviderInstanceDisabledError" ||
          error._tag === "PlacementCapacityError"
        ) {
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
