import { msg } from "gt-i18n";
import { translatableMessage, withI18nMessage } from "../errors/translatable.ts";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import type { ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import {
  CommandId,
  CheckpointId,
  CheckpointScopeId,
  MessageId,
  type NodeId,
  type PlanId,
  type ProjectId,
  type RunAttemptId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
  type GuestMessageId,
  type GuestShareId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment, UploadChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ThreadEnvMode } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2CheckpointUnavailableError,
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2Command,
  type OrchestrationV2CreationSource,
  type OrchestrationV2GetThreadProjectionInput,
  type ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ProjectIconOverride,
  ProjectScript,
  ProjectTrackedFolder,
} from "@t3tools/contracts/project";
import type {
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ThreadLinkedPullRequest } from "@t3tools/contracts/threadPullRequest";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { setBackgroundUse } from "../connection/backgroundUse.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  currentSession,
  EnvironmentRpcUnavailableError,
  getInitialServerConfig,
  isLostTransportCause,
  request,
  requestInSession,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { EnvironmentThreads } from "../state/environmentThreads.ts";
import { findRevertCheckpoint } from "../state/threadCheckpoints.ts";

interface CommandMetadata {
  readonly commandId?: CommandId;
  readonly createdAt?: string;
  readonly creationSource?: OrchestrationV2CreationSource;
}

export interface CreateProjectInput extends CommandMetadata {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly createWorkspaceRootIfMissing?: boolean;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
}

export interface UpdateProjectInput extends CommandMetadata {
  readonly projectId: ProjectId;
  readonly title?: string;
  readonly workspaceRoot?: string;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly autoPull?: boolean;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly faviconPath?: string | null;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  /** Replaces the whole list. Paths only mean something on the project's own environment. */
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
  /** Added to, and removed by path from, the list as the server has it. */
  readonly trackFolders?: ReadonlyArray<ProjectTrackedFolder>;
  readonly untrackFolders?: ReadonlyArray<string>;
  readonly pinned?: boolean;
  readonly archived?: boolean;
}

export interface DeleteProjectInput extends CommandMetadata {
  readonly projectId: ProjectId;
  readonly force?: boolean;
  readonly expectedThreadIds?: ReadonlyArray<ThreadId>;
  readonly snapshotSequence?: number;
}

export interface CreateThreadInput extends CommandMetadata {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
}

export interface ThreadCommandInput extends CommandMetadata {
  readonly threadId: ThreadId;
}

export interface DeleteThreadInput extends ThreadCommandInput {
  /** The server deletes only a thread with no runs and no messages. */
  readonly onlyIfUnused?: boolean;
}
export type ArchiveThreadInput = ThreadCommandInput;
export type UnarchiveThreadInput = ThreadCommandInput;
export type SettleThreadInput = ThreadCommandInput;

export interface UnsettleThreadInput extends ThreadCommandInput {
  readonly reason: "user";
  readonly restoreUnsettledAt?: string | null;
}

export interface PinThreadInput extends ThreadCommandInput {
  readonly orderKey?: string;
}
export type UnpinThreadInput = ThreadCommandInput;

export interface ReorderPinnedThreadInput extends ThreadCommandInput {
  readonly orderKey: string;
}

export interface ReorderActiveThreadInput extends ThreadCommandInput {
  readonly orderKey: string;
}

export interface SnoozeThreadInput extends ThreadCommandInput {
  readonly snoozedUntil: string;
}

export interface UnsnoozeThreadInput extends ThreadCommandInput {
  readonly reason: "user";
}

export interface VisitThreadInput extends ThreadCommandInput {
  readonly visitedAt: string;
  /** Counts toward search frecency; `searchQuery` is the palette query that picked it. */
  readonly opened?: boolean;
  readonly searchQuery?: string;
}

export type MarkThreadUnreadInput = ThreadCommandInput;

export interface UpdateThreadMetadataInput extends ThreadCommandInput {
  readonly limitRecovery?:
    | import("@t3tools/contracts/orchestrationV2").OrchestrationV2LimitRecoveryUpdate
    | null;
  readonly title?: string;
  readonly modelSelection?: ModelSelection;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly regenerateTitle?: boolean;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null;
  readonly expectedBranch?: string | null | undefined;
  readonly expectedEmpty?: boolean;
}

export interface SetThreadRuntimeModeInput extends ThreadCommandInput {
  readonly runtimeMode: RuntimeMode;
}

export interface SetThreadInteractionModeInput extends ThreadCommandInput {
  readonly interactionMode: ProviderInteractionMode;
}

export interface SetThreadToolOverridesInput extends ThreadCommandInput {
  readonly toolOverrides: ThreadToolOverrides;
}

export interface SetThreadGroupInput extends ThreadCommandInput {
  readonly group: ThreadGroup | null;
  /** The group the caller saw. A thread that changed group since then rejects the edit. */
  readonly expectedGroup?: ThreadGroup | null;
}

export interface SetThreadCaptainInput extends ThreadCommandInput {
  readonly captain: boolean;
}

export interface AssignThreadCaptainInput extends ThreadCommandInput {
  /** The captain to move it to, or the one to take it back from. */
  readonly move: { readonly to: ThreadId } | { readonly from: ThreadId };
}

interface StartThreadBootstrap {
  readonly createThread?: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly createdAt: string;
    /** The group the new thread starts in. */
    readonly group?: ThreadGroup;
    /** Starts the new thread as a captain. */
    readonly captain?: boolean;
  };
  /**
   * Avoids a round trip to fetch thread metadata when preparing a worktree for a loaded thread.
   * Used only with an explicit `modelSelection`; otherwise the server's current one is read.
   */
  readonly existingThread?: {
    readonly projectId: ProjectId;
    readonly title: string;
  };
  readonly prepareWorktree?: {
    readonly requireWorktree?: boolean;
    readonly projectCwd: string;
    readonly baseBranch?: string;
    readonly plainProjectBaseBranch?: string;
    readonly branch?: string;
    readonly startFromOrigin?: boolean;
    /** Tracked repositories to give a worktree; absent leaves the choice to the server. */
    readonly repositories?: ReadonlyArray<{ readonly path: string }>;
  };
  readonly runSetupScript?: boolean;
}

export interface StartThreadTurnInput extends ThreadCommandInput {
  readonly manualContinuationOfRunId?: RunId;
  readonly message: {
    readonly messageId: MessageId;
    readonly role: "user";
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
    readonly context?: import("@t3tools/contracts/composerContext").OrchestrationMessageContext;
    readonly idleCompaction?: import("@t3tools/contracts/orchestrationV2").OrchestrationV2IdleCompaction;
  };
  readonly modelSelection?: ModelSelection;
  readonly titleSeed?: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly bootstrap?: StartThreadBootstrap;
  readonly sourceProposedPlan?: { readonly threadId: ThreadId; readonly planId: PlanId };
  readonly dispatchMode?: "auto" | "queue" | "steer" | "restart" | "start";
  /** Start a new provider session; needs the server's `freshContext` capability. */
  readonly freshContext?: boolean;
  /** Defaults to true. Callers with their own retry queue opt out so a dead socket fails fast. */
  readonly resendAfterSocketLoss?: boolean;
  /**
   * Without a session, waits up to 15 seconds for the next one. Only for a sender that keeps the
   * text until `onSent` and reports no failure before.
   */
  readonly waitForSession?: boolean;
  /** Called when the message leaves. Until then only this client has its text. */
  readonly onSent?: () => void;
}

export interface InterruptThreadTurnInput extends ThreadCommandInput {
  readonly runId?: RunId;
  readonly subagentId?: NodeId;
  readonly turnId?: string;
}

export interface RespondToThreadApprovalInput extends ThreadCommandInput {
  readonly requestId: RuntimeRequestId;
  readonly decision: ProviderApprovalDecision;
  readonly feedback?: string;
}

export interface RespondToThreadUserInputInput extends ThreadCommandInput {
  readonly requestId: RuntimeRequestId;
  readonly answers: ProviderUserInputAnswers;
  readonly modelSelection?: ModelSelection;
  readonly attachmentsByQuestionId?: import("@t3tools/contracts/providerPolicy").UserInputAttachments;
}

export interface DismissThreadUserInputInput extends ThreadCommandInput {
  readonly requestId: RuntimeRequestId;
}

export interface RevertThreadCheckpointInput extends ThreadCommandInput {
  readonly restoreFiles?: boolean;
  readonly checkpointId?: string;
  readonly scopeId?: string;
  readonly turnCount?: number;
}

export type StopThreadSessionInput = ThreadCommandInput;

export interface ForkThreadFromRunInput extends CommandMetadata {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly runId: RunId;
  readonly title?: string;
}

export interface ForkSideChatInput extends CommandMetadata {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly title?: string;
}

export interface MergeThreadBackInput extends CommandMetadata {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly runId: RunId;
}

export interface ResumeThreadQueueInput extends ThreadCommandInput {
  readonly runId?: RunId;
}

export interface PromoteQueuedRunInput extends ThreadCommandInput {
  readonly restartForSkillAttemptId?: RunAttemptId;
  readonly queuedRunId: RunId;
  readonly targetRunId: RunId;
}

export interface CancelQueuedRunInput extends ThreadCommandInput {
  readonly runId: RunId;
}

export interface ReorderQueuedRunInput extends ThreadCommandInput {
  readonly runId: RunId;
  readonly beforeRunId: RunId | null;
}

export interface RetryWorkspacePreparationInput extends ThreadCommandInput {
  readonly runId: RunId;
}

export interface EditQueuedRunInput extends ThreadCommandInput {
  readonly modelSelection?: ModelSelection;
  readonly runId: RunId;
  readonly text: string;
  /**
   * Full replacement attachment list for the queued message. Omitted =
   * text-only edit that leaves attachments untouched.
   */
  readonly edit?: {
    readonly messageId: MessageId;
    readonly attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
    readonly context?: import("@t3tools/contracts/composerContext").OrchestrationMessageContext;
  };
}

const allocateCommandId = Effect.fn("EnvironmentCommands.allocateCommandId")(function* (
  input: CommandMetadata,
) {
  if (input.commandId !== undefined) return input.commandId;
  const random = yield* SecureRandom.SecureRandom;
  return CommandId.make(yield* random.uuidV4());
});

const CommandDispatchObserver = Context.Reference<((session: RpcSession) => void) | undefined>(
  "EnvironmentCommands/DispatchObserver",
  { defaultValue: () => undefined },
);

export function withCommandDispatch<A, E, R, D>(
  effect: Effect.Effect<A, E, R>,
  onDispatch: (session: RpcSession) => D,
) {
  return Effect.suspend(() => {
    let dispatched: D | undefined;
    return effect.pipe(
      Effect.provideService(CommandDispatchObserver, (session) => {
        dispatched = onDispatch(session);
      }),
      Effect.map((value) => ({ value, dispatched })),
    );
  });
}

const dispatch = Effect.fnUntraced(function* (command: OrchestrationV2Command) {
  const observe = yield* CommandDispatchObserver;
  if (observe === undefined)
    return yield* request(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, command);
  const session = yield* currentSession();
  observe(session);
  return yield* requestInSession(session, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, command);
});

// The socket can close after the server accepted the frame but before it answered.
// The server replays an accepted commandId from its receipt, so the same command
// waits out reconnect backoff until the supervisor stops trying. The resend cap
// stops a frame that kills the socket from looping.
const MAX_LOST_TRANSPORT_RESENDS = 2;

// Then the message goes back to its sender, so that a host that is gone does not keep the text.
const UNSENT_MESSAGE_WAIT = "15 seconds";

// A live socket can still carry a command the host never answers; the heartbeat
// alone would leave the send pending forever.
const MESSAGE_DISPATCH_TIMEOUT = "60 seconds";

const nextSession = (
  supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"],
  previous: Option.Option<RpcSession>,
) =>
  Effect.raceAllFirst([
    SubscriptionRef.changes(supervisor.session).pipe(
      Stream.filter(
        (session) =>
          Option.isSome(session) && !(Option.isSome(previous) && session.value === previous.value),
      ),
      Stream.runHead,
    ),
    SubscriptionRef.changes(supervisor.state).pipe(
      Stream.filter((state) => state.phase === "available" || state.phase === "blocked"),
      Stream.runHead,
      Effect.as(Option.none()),
    ),
    (supervisor.closed ?? Effect.never).pipe(Effect.as(Option.none())),
  ]);

const awaitSession = Effect.fn("EnvironmentCommands.awaitSession")(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  if (Option.isNone(yield* SubscriptionRef.get(supervisor.session)))
    yield* nextSession(supervisor, Option.none()).pipe(Effect.timeoutOption(UNSENT_MESSAGE_WAIT));
  return yield* currentSession();
});

const resendAfterSocketLoss = Effect.fn("EnvironmentCommands.resendAfterSocketLoss")(function* <
  A,
  E,
  R,
>(attempt: Effect.Effect<A, E, R>, kind: "command" | "read" = "command") {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  for (let resends = 0; ; resends += 1) {
    const attemptSession = yield* SubscriptionRef.get(supervisor.session);
    const exit = yield* Effect.exit(attempt);
    if (Exit.isSuccess(exit)) return exit.value;
    if (!isLostTransportCause(exit.cause) || resends >= MAX_LOST_TRANSPORT_RESENDS)
      return yield* exit;
    // Leaving a phone app must not hold back a message that was lost with its socket.
    const resend = Symbol("resend");
    const usedBy = kind === "command" ? [supervisor.target.environmentId] : [];
    const replacement = yield* Effect.acquireUseRelease(
      Effect.sync(() => setBackgroundUse(resend, usedBy)),
      () => nextSession(supervisor, attemptSession),
      () => Effect.sync(() => setBackgroundUse(resend, [])),
    );
    if (Option.isNone(replacement)) return yield* exit;
  }
});
export { resendAfterSocketLoss };

// Checking a thread's items on every update costs too much for a send whose reply is on time.
const LATE_REPLY_DELAY = "1 second";

/** apps/web's message send: a 60-second answer timeout, resent after a lost socket as asked. */
export const dispatchMessage = Effect.fn("EnvironmentCommands.dispatchMessage")(function* (
  command: Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
  resend: boolean,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const attempt = dispatch(command).pipe(
    Effect.timeoutOrElse({
      duration: MESSAGE_DISPATCH_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new EnvironmentRpcUnavailableError({
            environmentId: supervisor.target.environmentId,
            outcomeUnknown: true,
            ...translatableMessage(
              msg`${{ host: supervisor.target.label }} did not confirm the message within 60 seconds.`,
            ),
          }),
        ),
    }),
  );
  const send = resend ? resendAfterSocketLoss(attempt) : attempt;
  if (command.deliveryIntent !== "steer" && command.deliveryIntent !== "auto") return yield* send;

  // The host commits a native steer before the provider reads it. The run keeps
  // its original message ID. A restart has no provider turn on its steering item.
  const threads = yield* Effect.serviceOption(EnvironmentThreads);
  if (Option.isNone(threads)) return yield* send;
  const ref = { environmentId: supervisor.target.environmentId, threadId: command.threadId };
  const recorded = threads.value.changes(ref, { onlyIfOpen: true }).pipe(
    Stream.filter(
      (state) =>
        state.status === "live" &&
        Option.exists(state.data, (thread) =>
          thread.turnItems.some(
            (item) =>
              item.type === "user_message" &&
              item.threadId === command.threadId &&
              item.messageId === command.messageId &&
              item.inputIntent === "steer" &&
              item.providerTurnId !== null &&
              (item.status === "pending" || item.status === "completed"),
          ),
        ),
    ),
    Stream.runHead,
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.never,
        onSome: ({ sequence }) => Effect.succeed({ sequence }),
      }),
    ),
    Effect.delay(LATE_REPLY_DELAY),
  );
  return yield* Effect.raceFirst(send, recorded);
});

const getProjection = (
  threadId: ThreadId,
  options?: Omit<OrchestrationV2GetThreadProjectionInput, "threadId">,
) =>
  request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
    threadId,
    acceptPrunedOffWindowMessages: true,
    ...options,
  });

// A dispatch uses the mode at commit time. Replaying after a lost reply could start a
// new run under permissions another client raised, so recovery only reads the original run.
export const confirmSideChatTurn = Effect.fn("EnvironmentCommands.confirmSideChatTurn")(
  function* (input: { readonly threadId: ThreadId; readonly messageId: MessageId }) {
    const { thread, runs } = yield* getProjection(input.threadId, { fields: ["runs"] }).pipe(
      Effect.timeout(2_000),
    );
    return (
      thread.id === input.threadId &&
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      runs.some((run) => run.userMessageId === input.messageId)
    );
  },
);

const persistAttachments = Effect.fn("EnvironmentCommands.persistAttachments")(function* (
  threadId: ThreadId,
  messageId: MessageId,
  attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>,
) {
  const stored = attachments.filter(
    (attachment): attachment is ChatAttachment => !("dataUrl" in attachment),
  );
  const uploads = attachments.filter(
    (attachment): attachment is UploadChatAttachment => "dataUrl" in attachment,
  );
  if (uploads.length === 0) return stored;
  const result = yield* request(WS_METHODS.assetsPersistChatAttachments, {
    threadId,
    messageId,
    attachments: uploads,
  });
  if (stored.length === 0) return result.attachments;
  const byUpload = new Map(
    uploads.map((attachment, index) => [attachment, result.attachments[index]]),
  );
  return attachments.flatMap((attachment) => {
    if (!("dataUrl" in attachment)) return [attachment];
    const persisted = byUpload.get(attachment);
    return persisted === undefined ? [] : [persisted];
  });
});

const mutateProject = Effect.fn("EnvironmentCommands.mutateProject")(function* (
  mutation:
    | {
        readonly type: "project.create";
        readonly commandId: CommandId;
        readonly projectId: ProjectId;
        readonly title: string;
        readonly workspaceRoot: string;
        readonly createWorkspaceRootIfMissing?: boolean;
        readonly defaultModelSelection?: ModelSelection | null;
        readonly scripts?: ReadonlyArray<ProjectScript>;
        readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
      }
    | {
        readonly type: "project.update";
        readonly commandId: CommandId;
        readonly projectId: ProjectId;
        readonly title?: string;
        readonly workspaceRoot?: string;
        readonly defaultModelSelection?: ModelSelection | null;
        readonly scripts?: ReadonlyArray<ProjectScript>;
        readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
        readonly trackFolders?: ReadonlyArray<ProjectTrackedFolder>;
        readonly untrackFolders?: ReadonlyArray<string>;
      }
    | {
        readonly type: "project.delete";
        readonly commandId: CommandId;
        readonly projectId: ProjectId;
        readonly force?: boolean;
        readonly expectedThreadIds?: ReadonlyArray<ThreadId>;
        readonly snapshotSequence?: number;
      },
) {
  return yield* request(WS_METHODS.projectsMutate, mutation);
});

export const createProject = Effect.fn("EnvironmentCommands.createProject")(function* (
  input: CreateProjectInput,
) {
  return yield* mutateProject({
    type: "project.create",
    commandId: yield* allocateCommandId(input),
    projectId: input.projectId,
    title: input.title,
    workspaceRoot: input.workspaceRoot,
    ...(input.createWorkspaceRootIfMissing === undefined
      ? {}
      : { createWorkspaceRootIfMissing: input.createWorkspaceRootIfMissing }),
    ...(input.defaultModelSelection === undefined
      ? {}
      : { defaultModelSelection: input.defaultModelSelection }),
    ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
    ...(input.trackedFolders === undefined ? {} : { trackedFolders: input.trackedFolders }),
  });
});

export const updateProject = Effect.fn("EnvironmentCommands.updateProject")(function* (
  input: UpdateProjectInput,
) {
  return yield* mutateProject({
    type: "project.update",
    commandId: yield* allocateCommandId(input),
    projectId: input.projectId,
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot }),
    ...(input.defaultModelSelection === undefined
      ? {}
      : { defaultModelSelection: input.defaultModelSelection }),
    ...(input.autoPull === undefined ? {} : { autoPull: input.autoPull }),
    ...(input.projectIcon === undefined ? {} : { projectIcon: input.projectIcon }),
    ...(input.faviconPath === undefined ? {} : { faviconPath: input.faviconPath }),
    ...(input.defaultThreadEnvMode === undefined
      ? {}
      : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
    ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
    ...(input.trackedFolders === undefined ? {} : { trackedFolders: input.trackedFolders }),
    ...(input.trackFolders === undefined ? {} : { trackFolders: input.trackFolders }),
    ...(input.untrackFolders === undefined ? {} : { untrackFolders: input.untrackFolders }),
    ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
    ...(input.archived === undefined ? {} : { archived: input.archived }),
  });
});

export const deleteProject = Effect.fn("EnvironmentCommands.deleteProject")(function* (
  input: DeleteProjectInput,
) {
  return yield* mutateProject({
    type: "project.delete",
    commandId: yield* allocateCommandId(input),
    projectId: input.projectId,
    ...(input.force === undefined ? {} : { force: input.force }),
    ...(input.expectedThreadIds === undefined
      ? {}
      : { expectedThreadIds: input.expectedThreadIds }),
    ...(input.snapshotSequence === undefined ? {} : { snapshotSequence: input.snapshotSequence }),
  });
});

export const createThread = Effect.fn("EnvironmentCommands.createThread")(function* (
  input: CreateThreadInput,
) {
  return yield* dispatch({
    type: "thread.create",
    commandId: yield* allocateCommandId(input),
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    threadId: input.threadId,
    projectId: input.projectId,
    title: input.title,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    branch: input.branch,
    worktreePath: input.worktreePath,
  });
});

function simpleThreadCommand(
  type: "thread.archive" | "thread.unarchive" | "thread.settle" | "thread.pin" | "thread.unpin",
  input: ThreadCommandInput,
) {
  return allocateCommandId(input).pipe(
    Effect.flatMap((commandId) => dispatch({ type, commandId, threadId: input.threadId })),
  );
}

export const deleteThread = Effect.fn("EnvironmentCommands.deleteThread")(function* (
  input: DeleteThreadInput,
) {
  return yield* dispatch({
    type: "thread.delete",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    ...(input.onlyIfUnused === undefined ? {} : { onlyIfUnused: input.onlyIfUnused }),
  });
});

export interface CloseGuestShareInput extends ThreadCommandInput {
  readonly shareId: GuestShareId;
}
export const closeGuestShare = Effect.fn("EnvironmentCommands.closeGuestShare")(function* (
  input: CloseGuestShareInput,
) {
  return yield* dispatch({
    type: "thread.guest-share.close",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    shareId: input.shareId,
  });
});

export interface ResolveGuestMessageInput extends ThreadCommandInput {
  readonly guestMessageId: GuestMessageId;
  readonly decision: "send" | "dismiss";
  readonly creationSource?: "web" | "mobile";
}
/** Send runs the guest's text as a normal turn; the server supplies the text, not the client. */
export const resolveGuestMessage = Effect.fn("EnvironmentCommands.resolveGuestMessage")(function* (
  input: ResolveGuestMessageInput,
) {
  const commandId = yield* allocateCommandId(input);
  if (input.decision === "dismiss") {
    return yield* dispatch({
      type: "thread.guest-message.dismiss",
      commandId,
      threadId: input.threadId,
      guestMessageId: input.guestMessageId,
    });
  }
  return yield* dispatch({
    type: "message.dispatch",
    commandId,
    threadId: input.threadId,
    messageId: MessageId.make(commandId),
    guestMessageId: input.guestMessageId,
    text: "",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
  });
});

export const archiveThread = Effect.fn("EnvironmentCommands.archiveThread")(function* (
  input: ArchiveThreadInput,
) {
  return yield* simpleThreadCommand("thread.archive", input);
});

export const unarchiveThread = Effect.fn("EnvironmentCommands.unarchiveThread")(function* (
  input: UnarchiveThreadInput,
) {
  return yield* simpleThreadCommand("thread.unarchive", input);
});

const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
const isOrchestrationV2DispatchCommandError = Schema.is(OrchestrationV2DispatchCommandError);

const SETTLE_BLOCKER_MESSAGES: ReadonlyArray<readonly [string, string]> = [
  [
    "is waiting on an approval or question. Answer it before settling.",
    msg("This thread is waiting on an approval or question. Answer it before settling."),
  ],
  [
    "is still running. Stop it before settling.",
    msg("This thread is still running. Stop it before settling."),
  ],
  [
    "has a queued message. Send it or remove it from the queue before settling.",
    msg("This thread has a queued message. Send it or remove it from the queue before settling."),
  ],
  [
    "is still running background agents or commands, and settling would end them.",
    msg(
      "This thread is still running background agents or commands, and settling would end them. Wait for them to finish, open the thread to stop them, or snooze it instead.",
    ),
  ],
];

/** Localizes refused `thread.settle` errors, including older servers that prefix the thread id. */
function localizeSettleThreadError<E>(error: E): E {
  if (
    !isOrchestrationV2DispatchCommandError(error) &&
    !isOrchestrationDispatchCommandError(error)
  ) {
    return error;
  }
  for (const [needle, localized] of SETTLE_BLOCKER_MESSAGES) {
    if (error.message.includes(needle)) {
      return withI18nMessage(error, localized);
    }
  }
  return error;
}

export const settleThread = Effect.fn("EnvironmentCommands.settleThread")(function* (
  input: SettleThreadInput,
) {
  return yield* simpleThreadCommand("thread.settle", input).pipe(
    Effect.mapError(localizeSettleThreadError),
  );
});

export const pinThread = Effect.fn("EnvironmentCommands.pinThread")(function* (
  input: PinThreadInput,
) {
  const commandId = yield* allocateCommandId(input);
  return yield* dispatch({
    type: "thread.pin",
    commandId,
    threadId: input.threadId,
    ...(input.orderKey === undefined ? {} : { orderKey: input.orderKey }),
  });
});

export interface SetThreadAutoSettleInput extends ThreadCommandInput {
  readonly enabled: boolean;
}
export const setThreadAutoSettle = Effect.fn("EnvironmentCommands.setThreadAutoSettle")(function* (
  input: SetThreadAutoSettleInput,
) {
  return yield* dispatch({
    type: "thread.auto-settle.set",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    enabled: input.enabled,
  });
});

export const reorderPinnedThread = Effect.fn("EnvironmentCommands.reorderPinnedThread")(function* (
  input: ReorderPinnedThreadInput,
) {
  const commandId = yield* allocateCommandId(input);
  return yield* dispatch({
    type: "thread.pin.reorder",
    commandId,
    threadId: input.threadId,
    orderKey: input.orderKey,
  });
});

export const reorderActiveThread = Effect.fn("EnvironmentCommands.reorderActiveThread")(function* (
  input: ReorderActiveThreadInput,
) {
  return yield* dispatch({
    type: "thread.active.reorder",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    orderKey: input.orderKey,
  });
});

export const unpinThread = Effect.fn("EnvironmentCommands.unpinThread")(function* (
  input: UnpinThreadInput,
) {
  return yield* simpleThreadCommand("thread.unpin", input);
});

export const unsettleThread = Effect.fn("EnvironmentCommands.unsettleThread")(function* (
  input: UnsettleThreadInput,
) {
  return yield* dispatch({
    type: "thread.unsettle",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    reason: input.reason,
    ...(input.restoreUnsettledAt === undefined
      ? {}
      : { restoreUnsettledAt: input.restoreUnsettledAt }),
  });
});

export const snoozeThread = Effect.fn("EnvironmentCommands.snoozeThread")(function* (
  input: SnoozeThreadInput,
) {
  return yield* dispatch({
    type: "thread.snooze",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    snoozedUntil: input.snoozedUntil,
  });
});

export const unsnoozeThread = Effect.fn("EnvironmentCommands.unsnoozeThread")(function* (
  input: UnsnoozeThreadInput,
) {
  return yield* dispatch({
    type: "thread.unsnooze",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    reason: input.reason,
  });
});

export const visitThread = Effect.fn("EnvironmentCommands.visitThread")(function* (
  input: VisitThreadInput,
) {
  return yield* dispatch({
    type: "thread.visit",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    visitedAt: input.visitedAt,
    ...(input.opened ? { opened: true } : {}),
    ...(input.searchQuery ? { searchQuery: input.searchQuery } : {}),
  });
});

export const markThreadUnread = Effect.fn("EnvironmentCommands.markThreadUnread")(function* (
  input: MarkThreadUnreadInput,
) {
  return yield* dispatch({
    type: "thread.mark-unread",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
  });
});

export const updateThreadMetadata = Effect.fn("EnvironmentCommands.updateThreadMetadata")(
  function* (input: UpdateThreadMetadataInput) {
    const commandId = yield* allocateCommandId(input);
    let result = null;
    if (
      input.title !== undefined ||
      input.branch !== undefined ||
      input.worktreePath !== undefined ||
      input.regenerateTitle !== undefined ||
      input.linkedPullRequest !== undefined ||
      input.limitRecovery !== undefined
    ) {
      result = yield* dispatch({
        type: "thread.metadata.update",
        ...(input.limitRecovery === undefined ? {} : { limitRecovery: input.limitRecovery }),
        commandId,
        threadId: input.threadId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.branch === undefined ? {} : { branch: input.branch }),
        ...(input.worktreePath === undefined ? {} : { worktreePath: input.worktreePath }),
        ...(input.expectedBranch === undefined ? {} : { expectedBranch: input.expectedBranch }),
        ...(input.expectedEmpty === true ? { expectedEmpty: true } : {}),
        ...(input.regenerateTitle === undefined ? {} : { regenerateTitle: input.regenerateTitle }),
        ...(input.linkedPullRequest === undefined
          ? {}
          : { linkedPullRequest: input.linkedPullRequest }),
      });
    }
    if (input.modelSelection !== undefined) {
      result = yield* dispatch({
        type: "thread.model-selection.set",
        commandId: result === null ? commandId : CommandId.make(`${commandId}:model-selection`),
        threadId: input.threadId,
        modelSelection: input.modelSelection,
      });
    }
    return result ?? { sequence: 0 };
  },
);

export const setThreadRuntimeMode = Effect.fn("EnvironmentCommands.setThreadRuntimeMode")(
  function* (input: SetThreadRuntimeModeInput) {
    return yield* dispatch({
      type: "thread.runtime-mode.set",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      runtimeMode: input.runtimeMode,
    });
  },
);

export const setThreadInteractionMode = Effect.fn("EnvironmentCommands.setThreadInteractionMode")(
  function* (input: SetThreadInteractionModeInput) {
    return yield* dispatch({
      type: "thread.interaction-mode.set",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      interactionMode: input.interactionMode,
    });
  },
);

export const setThreadToolOverrides = Effect.fn("EnvironmentCommands.setThreadToolOverrides")(
  function* (input: SetThreadToolOverridesInput) {
    return yield* dispatch({
      type: "thread.tool-overrides.set",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      toolOverrides: input.toolOverrides,
    });
  },
);

export const setThreadGroup = Effect.fn("EnvironmentCommands.setThreadGroup")(function* (
  input: SetThreadGroupInput,
) {
  return yield* dispatch({
    type: "thread.group.set",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    group: input.group,
    ...(input.expectedGroup === undefined ? {} : { expectedGroup: input.expectedGroup }),
  });
});

export const setThreadCaptain = Effect.fn("EnvironmentCommands.setThreadCaptain")(function* (
  input: SetThreadCaptainInput,
) {
  return yield* dispatch({
    type: "thread.captain.set",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    captain: input.captain,
  });
});

export const assignThreadCaptain = Effect.fn("EnvironmentCommands.assignThreadCaptain")(function* (
  input: AssignThreadCaptainInput,
) {
  return yield* dispatch({
    type: "thread.captain.assign",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    ...("to" in input.move
      ? { captainThreadId: input.move.to }
      : { captainThreadId: null, expectedCaptainThreadId: input.move.from }),
  });
});

// Servers without native resume dispatch command.text verbatim; newer ones clear
// it when manualContinuationOfRunId is set.
const MANUAL_CONTINUATION_FALLBACK_TEXT = "Continue where you left off.";

export const startThreadTurn = Effect.fn("EnvironmentCommands.startThreadTurn")(function* (
  input: StartThreadTurnInput,
) {
  if (input.waitForSession) yield* awaitSession();
  const commandId = yield* allocateCommandId(input);
  const attachments = yield* persistAttachments(
    input.threadId,
    input.message.messageId,
    input.message.attachments,
  );
  const context = remapComposerContextAttachments(
    input.message.context,
    input.message.attachments,
    attachments,
  );
  const resend = input.resendAfterSocketLoss ?? true;
  input.onSent?.();
  const bootstrap = input.bootstrap?.createThread;
  const existingThread = input.bootstrap?.existingThread;
  const prepareWorktree = input.bootstrap?.prepareWorktree;
  if (bootstrap !== undefined || prepareWorktree !== undefined) {
    const thread =
      bootstrap ??
      (existingThread !== undefined && input.modelSelection !== undefined
        ? { ...existingThread, modelSelection: input.modelSelection }
        : (yield* getProjection(input.threadId, { fields: [] })).thread);
    const workspaceStrategy =
      prepareWorktree !== undefined
        ? {
            type: "worktree" as const,
            ...(prepareWorktree.baseBranch === undefined
              ? {}
              : { baseRef: prepareWorktree.baseBranch }),
            ...(prepareWorktree.plainProjectBaseBranch === undefined
              ? {}
              : { plainProjectBaseRef: prepareWorktree.plainProjectBaseBranch }),
            ...(prepareWorktree.branch === undefined ? {} : { branch: prepareWorktree.branch }),
            ...(prepareWorktree.startFromOrigin === undefined
              ? {}
              : { startFromOrigin: prepareWorktree.startFromOrigin }),
            ...(prepareWorktree.repositories === undefined
              ? {}
              : { repositories: prepareWorktree.repositories }),
          }
        : bootstrap?.worktreePath
          ? {
              type: "existing_worktree" as const,
              worktreePath: bootstrap.worktreePath,
              ...(bootstrap.branch === null ? {} : { branch: bootstrap.branch }),
            }
          : {
              type: "root" as const,
              ...(bootstrap?.branch === null || bootstrap?.branch === undefined
                ? {}
                : { branch: bootstrap.branch }),
            };
    const launch = request(ORCHESTRATION_V2_WS_METHODS.launchThread, {
      commandId,
      creationSource: input.creationSource ?? "web",
      threadId: input.threadId,
      ...(bootstrap === undefined ? { reuseExistingThread: true } : {}),
      projectId: thread.projectId,
      title: input.titleSeed ?? thread.title,
      generateTitle: input.titleSeed !== undefined,
      modelSelection: input.modelSelection ?? thread.modelSelection,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      workspaceStrategy,
      ...(bootstrap?.group === undefined ? {} : { group: bootstrap.group }),
      ...(bootstrap?.captain === true ? { captain: true } : {}),
      initialMessage: {
        messageId: input.message.messageId,
        text: input.message.text,
        ...(context ? { context } : {}),
        attachments,
      },
    });
    return yield* resend ? resendAfterSocketLoss(launch) : launch;
  }

  const requestedMode = input.dispatchMode ?? "auto";
  if (requestedMode === "start") {
    return yield* dispatchMessage(
      {
        type: "message.dispatch",
        commandId,
        createdBy: "user",
        creationSource: input.creationSource ?? "web",
        threadId: input.threadId,
        messageId: input.message.messageId,
        ...(input.manualContinuationOfRunId === undefined
          ? {}
          : { manualContinuationOfRunId: input.manualContinuationOfRunId }),
        text:
          input.manualContinuationOfRunId !== undefined &&
          input.message.text.trim().length === 0 &&
          attachments.length === 0
            ? MANUAL_CONTINUATION_FALLBACK_TEXT
            : input.message.text,
        ...(context ? { context } : {}),
        ...(input.message.idleCompaction === undefined
          ? {}
          : { idleCompaction: input.message.idleCompaction }),
        attachments,
        ...(input.titleSeed === undefined ? {} : { titleSeed: input.titleSeed }),
        ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        ...(input.sourceProposedPlan === undefined
          ? {}
          : { sourcePlanRef: input.sourceProposedPlan }),
        ...(input.freshContext ? { freshContext: true } : {}),
        dispatchMode: { type: "start_immediately" },
      },
      resend,
    );
  }

  const dispatchMode =
    requestedMode === "queue"
      ? ({ type: "queue_after_active" } as const)
      : ({ type: "start_immediately" } as const);
  return yield* dispatchMessage(
    {
      type: "message.dispatch",
      commandId,
      createdBy: "user",
      creationSource: input.creationSource ?? "web",
      threadId: input.threadId,
      messageId: input.message.messageId,
      text: input.message.text,
      ...(context ? { context } : {}),
      ...(input.message.idleCompaction === undefined
        ? {}
        : { idleCompaction: input.message.idleCompaction }),
      attachments,
      ...(input.titleSeed === undefined ? {} : { titleSeed: input.titleSeed }),
      ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
      ...(input.sourceProposedPlan === undefined
        ? {}
        : { sourcePlanRef: input.sourceProposedPlan }),
      ...(input.freshContext ? { freshContext: true } : {}),
      ...(requestedMode !== "queue" ? { deliveryIntent: requestedMode } : {}),
      dispatchMode,
    },
    resend,
  );
});

export const interruptThreadTurn = Effect.fn("EnvironmentCommands.interruptThreadTurn")(function* (
  input: InterruptThreadTurnInput,
) {
  let threadId = input.threadId;
  if (input.subagentId !== undefined) {
    const projection = yield* getProjection(input.threadId, {
      fields: ["subagents"],
      subagentId: input.subagentId,
    });
    const subagent = projection.subagents.find((agent) => agent.id === input.subagentId);
    if (subagent?.origin === "app_owned" && subagent.childThreadId !== null) {
      // The parent ends the task even when its child lost track of it. Older
      // servers reject this for app-owned tasks, so the child stop below still runs.
      if (subagent.runId !== null) {
        yield* dispatch({
          type: "subagent.stop",
          commandId: yield* allocateCommandId({}),
          threadId: input.threadId,
          runId: subagent.runId,
          subagentId: subagent.id,
        }).pipe(Effect.ignore);
      }
      threadId = subagent.childThreadId;
    } else {
      if (subagent?.runId == null) return { sequence: 0 };
      return yield* dispatch({
        type: "subagent.stop",
        commandId: yield* allocateCommandId(input),
        threadId: input.threadId,
        runId: subagent.runId,
        subagentId: subagent.id,
      });
    }
  }
  // A run named by the caller belongs to the parent, not the rerouted child.
  let runId =
    threadId === input.threadId ? (input.runId ?? (input.turnId as RunId | undefined)) : undefined;
  if (runId === undefined) {
    const config = yield* getInitialServerConfig();
    if (config.environment.capabilities.threadStop === true) {
      // A paginated projection can omit commands still running from earlier turns.
      return yield* dispatch({
        type: "thread.stop",
        commandId: yield* allocateCommandId(input),
        threadId,
      });
    }
  }
  if (runId === undefined) {
    const projection = yield* getProjection(threadId, {
      fields: ["runs", "providerThreads", "turnItems"],
    });
    runId = projection.runs.findLast(
      (run) =>
        run.status === "preparing" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "waiting",
    )?.id;
    if (runId === undefined) {
      const latestRun = projection.runs.at(-1);
      if (
        derivePendingBackgroundWork({
          latestRun,
          providerThreads: projection.providerThreads,
          turnItems: projection.turnItems,
          activeProviderThreadId: projection.thread.activeProviderThreadId,
          runs: projection.runs,
        }).length > 0
      ) {
        runId = latestRun?.id;
      }
    }
    if (runId === undefined) {
      let result = { sequence: 0 };
      for (const link of visibleThreadPullRequests(projection.thread.pullRequests ?? [])) {
        if (link.watch === undefined) continue;
        result = yield* dispatch({
          type: "thread.pull-request.watch",
          commandId: yield* allocateCommandId(result.sequence === 0 ? input : {}),
          threadId,
          host: link.host,
          repository: link.repository,
          number: link.number,
          watching: false,
        });
      }
      return result;
    }
  }
  if (runId === undefined) return { sequence: 0 };
  return yield* dispatch({
    type: "run.interrupt",
    commandId: yield* allocateCommandId(input),
    threadId,
    runId,
    holdQueue: true,
  });
});

export const respondToThreadApproval = Effect.fn("EnvironmentCommands.respondToThreadApproval")(
  function* (input: RespondToThreadApprovalInput) {
    return yield* dispatch({
      type: "runtime-request.respond",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      requestId: input.requestId,
      decision: input.decision,
      ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
    });
  },
);

export const respondToThreadUserInput = Effect.fn("EnvironmentCommands.respondToThreadUserInput")(
  function* (input: RespondToThreadUserInputInput) {
    return yield* dispatch({
      type: "runtime-request.respond",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      requestId: input.requestId,
      answers: input.answers,
      ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
      ...(input.attachmentsByQuestionId === undefined
        ? {}
        : { attachmentsByQuestionId: input.attachmentsByQuestionId }),
    });
  },
);

export const dismissThreadUserInput = Effect.fn("EnvironmentCommands.dismissThreadUserInput")(
  function* (input: DismissThreadUserInputInput) {
    return yield* dispatch({
      type: "thread.user-input.dismiss",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      requestId: input.requestId,
    });
  },
);

export const revertThreadCheckpoint = Effect.fn("EnvironmentCommands.revertThreadCheckpoint")(
  function* (input: RevertThreadCheckpointInput) {
    if (input.checkpointId !== undefined && input.scopeId !== undefined) {
      return yield* dispatch({
        type: "checkpoint.rollback",
        ...(input.restoreFiles === undefined ? {} : { restoreFiles: input.restoreFiles }),
        commandId: yield* allocateCommandId(input),
        threadId: input.threadId,
        scopeId: CheckpointScopeId.make(input.scopeId),
        checkpointId: CheckpointId.make(input.checkpointId),
      });
    }
    const projection = yield* getProjection(input.threadId, {
      fields: ["checkpoints", "checkpointScopes"],
      omitCheckpointFiles: true,
    });
    const checkpoint = findRevertCheckpoint(projection, input.turnCount);
    if (
      checkpoint === undefined ||
      (checkpoint.conversationOnly && input.restoreFiles !== false) ||
      // Missing or failed snapshots support conversation rewind only.
      (checkpoint.status !== "ready" &&
        !(input.restoreFiles === false && checkpoint.status !== "stale"))
    ) {
      const target =
        input.checkpointId === undefined
          ? `run ordinal ${input.turnCount ?? "unknown"}`
          : `checkpoint ${input.checkpointId}`;
      return yield* new OrchestrationV2CheckpointUnavailableError({
        threadId: input.threadId,
        target,
      });
    }
    return yield* dispatch({
      type: "checkpoint.rollback",
      ...(input.restoreFiles === undefined ? {} : { restoreFiles: input.restoreFiles }),
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      scopeId: checkpoint.scopeId,
      checkpointId: checkpoint.id,
    });
  },
);

export const stopThreadSession = Effect.fn("EnvironmentCommands.stopThreadSession")(function* (
  input: StopThreadSessionInput,
) {
  const projection = yield* getProjection(input.threadId, {
    fields: ["providerSessions"],
  });
  const commandId = yield* allocateCommandId(input);
  let result = { sequence: 0 };
  for (const session of projection.providerSessions) {
    result = yield* dispatch({
      type: "provider-session.detach",
      commandId: CommandId.make(`${commandId}:detach:${session.id}`),
      threadId: input.threadId,
      providerSessionId: session.id,
      reason: "client-requested",
    });
  }
  return result;
});

export const forkThreadFromRun = Effect.fn("EnvironmentCommands.forkThreadFromRun")(function* (
  input: ForkThreadFromRunInput,
) {
  return yield* dispatch({
    type: "thread.fork",
    commandId: yield* allocateCommandId(input),
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    sourceThreadId: input.sourceThreadId,
    targetThreadId: input.targetThreadId,
    sourcePoint: { type: "run", runId: input.runId },
    ...(input.title === undefined ? {} : { title: input.title }),
  });
});

/**
 * Forks the thread's latest stable point into a hidden side chat; works while it runs. A fork
 * lost to the socket is resent, so a retry cannot leave the first, empty side chat behind.
 */
export const forkSideChat = Effect.fn("EnvironmentCommands.forkSideChat")(function* (
  input: ForkSideChatInput,
) {
  return yield* resendAfterSocketLoss(
    dispatch({
      type: "thread.fork",
      commandId: yield* allocateCommandId(input),
      createdBy: "user",
      creationSource: input.creationSource ?? "web",
      sourceThreadId: input.sourceThreadId,
      targetThreadId: input.targetThreadId,
      sourcePoint: { type: "latest_stable" },
      sideChat: true,
      ...(input.title === undefined ? {} : { title: input.title }),
    }),
  );
});

export const mergeThreadBack = Effect.fn("EnvironmentCommands.mergeThreadBack")(function* (
  input: MergeThreadBackInput,
) {
  return yield* dispatch({
    type: "thread.merge_back",
    commandId: yield* allocateCommandId(input),
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    sourceThreadId: input.sourceThreadId,
    targetThreadId: input.targetThreadId,
    sourcePoint: { type: "run", runId: input.runId },
  });
});

export const resumeThreadQueue = Effect.fn("EnvironmentCommands.resumeThreadQueue")(function* (
  input: ResumeThreadQueueInput,
) {
  return yield* resendAfterSocketLoss(
    dispatch({
      ...(input.runId === undefined
        ? { type: "queue.resume" as const }
        : { type: "queued-run.start" as const, runId: input.runId }),
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
    }),
  );
});

export const promoteQueuedRun = Effect.fn("EnvironmentCommands.promoteQueuedRun")(function* (
  input: PromoteQueuedRunInput,
) {
  return yield* resendAfterSocketLoss(
    dispatch({
      type: "queued-message.promote-to-steer",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      queuedRunId: input.queuedRunId,
      targetRunId: input.targetRunId,
      ...(input.restartForSkillAttemptId === undefined
        ? {}
        : { restartForSkillAttemptId: input.restartForSkillAttemptId }),
    }),
  );
});

export const cancelQueuedRun = Effect.fn("EnvironmentCommands.cancelQueuedRun")(function* (
  input: CancelQueuedRunInput,
) {
  return yield* dispatch({
    type: "queued-run.cancel",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    runId: input.runId,
  });
});

export const reorderQueuedRun = Effect.fn("EnvironmentCommands.reorderQueuedRun")(function* (
  input: ReorderQueuedRunInput,
) {
  return yield* dispatch({
    type: "queued-run.reorder",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    runId: input.runId,
    beforeRunId: input.beforeRunId,
  });
});

export const retryWorkspacePreparation = Effect.fn("EnvironmentCommands.retryWorkspacePreparation")(
  function* (input: RetryWorkspacePreparationInput) {
    return yield* dispatch({
      type: "prepared-run.retry",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      runId: input.runId,
    });
  },
);

export const editQueuedRun = Effect.fn("EnvironmentCommands.editQueuedRun")(function* (
  input: EditQueuedRunInput,
) {
  const attachments =
    input.edit === undefined
      ? undefined
      : yield* persistAttachments(input.threadId, input.edit.messageId, input.edit.attachments);
  return yield* dispatch({
    type: "queued-run.edit",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    runId: input.runId,
    text: input.text,
    ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
    ...(attachments === undefined ? {} : { attachments }),
    ...(input.edit?.context && attachments
      ? {
          context: remapComposerContextAttachments(
            input.edit.context,
            input.edit.attachments,
            attachments,
          ),
        }
      : {}),
  });
});

export type LinkThreadPullRequestInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.pull-request.link" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export type UnlinkThreadPullRequestInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.pull-request.unlink" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export const linkThreadPullRequest = Effect.fn("EnvironmentCommands.linkThreadPullRequest")(
  function* (input: LinkThreadPullRequestInput) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.link",
      commandId: yield* allocateCommandId(input),
    });
  },
);
export type LinkThreadIssueInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.issue.link" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export type UnlinkThreadIssueInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.issue.unlink" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export const linkThreadIssue = Effect.fn("EnvironmentCommands.linkThreadIssue")(function* (
  input: LinkThreadIssueInput,
) {
  return yield* dispatch({
    ...input,
    type: "thread.issue.link",
    commandId: yield* allocateCommandId(input),
  });
});
export const unlinkThreadIssue = Effect.fn("EnvironmentCommands.unlinkThreadIssue")(function* (
  input: UnlinkThreadIssueInput,
) {
  return yield* dispatch({
    ...input,
    type: "thread.issue.unlink",
    commandId: yield* allocateCommandId(input),
  });
});
export type WatchThreadPullRequestInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.pull-request.watch" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export const watchThreadPullRequest = Effect.fn("EnvironmentCommands.watchThreadPullRequest")(
  function* (input: WatchThreadPullRequestInput) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.watch",
      commandId: yield* allocateCommandId(input),
    });
  },
);
export const unlinkThreadPullRequest = Effect.fn("EnvironmentCommands.unlinkThreadPullRequest")(
  function* (input: UnlinkThreadPullRequestInput) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.unlink",
      commandId: yield* allocateCommandId(input),
    });
  },
);
