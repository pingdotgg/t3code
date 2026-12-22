import {
  CommandId,
  type ClientSettings,
  type ModelSelection,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-i18n";
import {
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";

import { translatableMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError, isLostTransportCause } from "../rpc/client.ts";
import { createOptimisticThreadLifecycle } from "./threadLifecycle.ts";
import {
  type EnvironmentShellState,
  type EnvironmentShellStatus,
  type ShellCommandReceipt,
  shellCommandHistoryInvalidated,
} from "./shell.ts";
import { createThreadTriageOutbox } from "./threadTriageOutbox.ts";
import * as DateTime from "effect/DateTime";

import {
  type AtomCommand,
  createAtomCommandScheduler,
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  environmentConnectionAtom,
} from "./runtime.ts";
import { waitForTitleRegenerationOutcome } from "./threadTitleRegeneration.ts";
import {
  type DeleteThreadInput,
  type InterruptThreadTurnInput,
  type SetThreadGroupInput,
  type StartThreadTurnInput,
  type UpdateThreadMetadataInput,
  archiveThread,
  closeGuestShare,
  resolveGuestMessage,
  cancelQueuedRun,
  createThread,
  deleteThread,
  editQueuedRun,
  interruptThreadTurn,
  forkSideChat,
  continueSideChat,
  forkThreadFromRun,
  forkThreadToWorktree,
  markThreadUnread,
  mergeThreadBack,
  promoteQueuedRun,
  reorderQueuedRun,
  resumeThreadQueue,
  retryWorkspacePreparation,
  linkThreadPullRequest,
  linkThreadIssue,
  respondToThreadApproval,
  respondToThreadUserInput,
  dismissThreadUserInput,
  revertThreadCheckpoint,
  setThreadInteractionMode,
  setThreadRuntimeMode,
  setThreadGroup,
  setThreadToolOverrides,
  pinThread,
  reorderPinnedThread,
  reorderActiveThread,
  setThreadAutoSettle,
  settleThread,
  snoozeThread,
  startThreadTurn,
  stopThreadSession,
  unarchiveThread,
  unlinkThreadPullRequest,
  unlinkThreadIssue,
  unpinThread,
  unsettleThread,
  unsnoozeThread,
  updateThreadMetadata,
  withCommandDispatch,
  visitThread,
  watchThreadPullRequest,
} from "../operations/commands.ts";
import { connectionProjectionPhase } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import { bumpMcpGatewayRevision } from "./mcpGatewayRevision.ts";

export type LoadEarlierThreadHistoryInput = {
  readonly threadId: ThreadId;
  readonly throughEntryId?: string;
  readonly workAnchorId?: string;
  readonly detach?: boolean;
  readonly gapSeamItemId?: string;
  readonly throughStart?: boolean;
  readonly runId?: RunId | null;
};

function applySettle(
  thread: OrchestrationV2ThreadShell,
  now: DateTime.Utc,
  accepted: boolean,
): OrchestrationV2ThreadShell {
  return !accepted &&
    (thread.pendingRuntimeRequest !== null ||
      ["preparing", "queued", "starting", "running", "waiting"].includes(thread.status))
    ? thread
    : {
        ...thread,
        pendingRuntimeRequest: null,
        settledOverride: "settled",
        settledAt: thread.settledOverride === "settled" ? (thread.settledAt ?? now) : now,
        unsettledAt: thread.activeOrderKey == null ? thread.unsettledAt : null,
        activeOrderKey: null,
        activeOrderAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        snoozedAt: null,
        snoozedUntil: null,
      };
}

function applySnooze(
  thread: OrchestrationV2ThreadShell,
  snoozedUntil: string,
  now: DateTime.Utc,
  accepted: boolean,
): OrchestrationV2ThreadShell {
  return (!accepted &&
    ((thread.pendingRuntimeRequest !== null &&
      thread.pendingRuntimeRequest.kind !== "user_input") ||
      ["preparing", "queued", "starting"].includes(thread.status))) ||
    !(Date.parse(snoozedUntil) > DateTime.toEpochMillis(now))
    ? thread
    : {
        ...thread,
        snoozedUntil: DateTime.makeUnsafe(snoozedUntil),
        snoozedAt: now,
      };
}

// As the server does it: seen just before the latest completion, and a snooze that is over ends,
// or the row would say "Woke" again.
function applyMarkUnread(
  thread: OrchestrationV2ThreadShell,
  _input: unknown,
  now: DateTime.Utc,
): OrchestrationV2ThreadShell {
  return thread.lastVisitedAt === undefined || thread.latestRunCompletedAt == null
    ? thread
    : {
        ...thread,
        lastVisitedAt: DateTime.subtract(thread.latestRunCompletedAt, { milliseconds: 1 }),
        ...(thread.snoozedUntil != null && DateTime.isLessThanOrEqualTo(thread.snoozedUntil, now)
          ? { snoozedUntil: null, snoozedAt: null }
          : {}),
      };
}

function applySetGroup(
  thread: OrchestrationV2ThreadShell,
  input: Pick<SetThreadGroupInput, "group">,
): OrchestrationV2ThreadShell {
  return { ...thread, group: input.group };
}

// Lists leave archived rows out. Until accepted, a thread with tasks at work stays: the server
// refuses it.
function applyArchive(
  thread: OrchestrationV2ThreadShell,
  _input: unknown,
  now: DateTime.Utc,
  accepted: boolean,
): OrchestrationV2ThreadShell {
  return !accepted && (thread.runningSubagentCount ?? 0) > 0
    ? thread
    : { ...thread, archivedAt: now };
}

// Hides the row as an archive does: `deletedAt` would also close the open thread, before the
// server can refuse. The server keeps a thread in use without an error when asked `onlyIfUnused`.
function applyDelete(
  thread: OrchestrationV2ThreadShell,
  input: Pick<DeleteThreadInput, "onlyIfUnused">,
  now: DateTime.Utc,
): OrchestrationV2ThreadShell {
  return input.onlyIfUnused === true ? thread : { ...thread, archivedAt: now };
}

function applyRename(
  thread: OrchestrationV2ThreadShell,
  input: Pick<UpdateThreadMetadataInput, "title">,
): OrchestrationV2ThreadShell {
  return input.title === undefined ? thread : { ...thread, title: input.title };
}

export function createThreadEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | SecureRandom.SecureRandom | R, E>,
  snapshotAtom: (environmentId: EnvironmentId) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  /** Offline settle and snooze are sent once this reports a synchronized shell. */
  shellStatusAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellStatus>,
  commandHistoryAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentShellState["commandHistory"]>,
  getLanguage?: (registry: AtomRegistry.AtomRegistry) => ClientSettings["uiLanguage"],
) {
  const scheduler = createAtomCommandScheduler();
  const concurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: string; input: { threadId: string } }) =>
      JSON.stringify([environmentId, input.threadId]),
  };
  const loadEarlierHistory = Effect.fn("ThreadCommands.loadEarlierHistory")(function* (
    input: LoadEarlierThreadHistoryInput,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const controller = yield* Effect.serviceOption(ThreadHistoryController.ThreadHistoryController);
    if (Option.isNone(controller)) {
      return {
        _tag: "noop",
      } satisfies ThreadHistoryController.ThreadHistoryLoadEarlierResult;
    }
    return yield* controller.value.loadEarlier(
      supervisor.target.environmentId,
      input.threadId,
      input.throughEntryId,
      input.workAnchorId,
      input.detach === undefined &&
        input.gapSeamItemId === undefined &&
        input.runId === undefined &&
        input.throughStart === undefined
        ? undefined
        : {
            ...(input.detach === undefined ? {} : { detach: input.detach }),
            ...(input.gapSeamItemId === undefined ? {} : { gapSeamItemId: input.gapSeamItemId }),
            ...(input.runId === undefined ? {} : { runId: input.runId }),
            ...(input.throughStart === undefined ? {} : { throughStart: input.throughStart }),
          },
    );
  });

  // Runs whether or not the server accepted the interrupt, so a stale cached item still
  // settles when Stop had nothing to interrupt; the interrupt's own failure still surfaces.
  // The repair is detached: its lookups must not hold the thread's serial command key, and
  // closing the thread cancels the repair, not the Stop that triggered it.
  const interruptTurn = Effect.fn("ThreadCommands.interruptTurn")(function* (
    input: InterruptThreadTurnInput,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const controller = yield* Effect.serviceOption(ThreadHistoryController.ThreadHistoryController);
    return yield* interruptThreadTurn(input).pipe(
      Effect.ensuring(
        Option.match(controller, {
          onNone: () => Effect.void,
          onSome: (value) =>
            value
              .reconcilePendingWork(supervisor.target.environmentId, input.threadId)
              .pipe(Effect.forkDetach, Effect.asVoid),
        }),
      ),
    );
  });

  const armTitleRegeneration = Effect.fn("ThreadCommands.armTitleRegeneration")(function* (input: {
    readonly threadId: ThreadId;
  }) {
    const random = yield* SecureRandom.SecureRandom;
    const requestId = CommandId.make(yield* random.uuidV4());
    const result = yield* updateThreadMetadata({
      threadId: input.threadId,
      regenerateTitle: true,
      commandId: requestId,
    });
    return { requestId, sequence: result.sequence };
  });

  // Counts the commands that move or remove a thread's row. A list that holds its rows while
  // environments synchronize (`stepSteadyShells`) shows the user's own change at once.
  const rowActionsAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.keepAlive),
  );
  const rowAction = <W extends { readonly environmentId: EnvironmentId }, A, E>(
    command: AtomCommand<W, A, E>,
  ): AtomCommand<W, A, E> => ({
    label: command.label,
    run: (registry, target) =>
      Effect.suspend(() => {
        registry.update(rowActionsAtom(target.environmentId), (count) => count + 1);
        return command.run(registry, target);
      }),
  });

  // The environment's time of the last sign-in to a server in a thread, until the app reloads.
  const mcpSignedInAtFamily = Atom.family((_key: string) =>
    Atom.make<number | null>(null).pipe(Atom.keepAlive),
  );
  const mcpSignInKey = (
    environmentId: EnvironmentId,
    input: { readonly threadId: ThreadId; readonly server: string },
  ) => JSON.stringify([environmentId, input.threadId, input.server]);
  const markMcpSignedIn = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    input: { readonly threadId: ThreadId; readonly server: string },
    signedInAt: string,
  ) =>
    registry.update(mcpSignedInAtFamily(mcpSignInKey(environmentId, input)), (current) =>
      Math.max(current ?? 0, Date.parse(signedInAt)),
    );
  const mcpNoticeSignedInFamily = Atom.family((key: string) => {
    const [signInKey, noticeAt] = JSON.parse(key) as [string, number];
    // A notice newer than the sign-in means the server needs one again.
    return Atom.make((get) => {
      const signedInAt = get(mcpSignedInAtFamily(signInKey));
      return signedInAt !== null && noticeAt <= signedInAt;
    });
  });
  /** Whether a sign-in notice, by its environment time, came before the server was signed in. */
  const mcpSignedInAtom = (
    environmentId: EnvironmentId,
    input: { readonly threadId: ThreadId; readonly server: string; readonly noticeAt: number },
  ) =>
    mcpNoticeSignedInFamily(JSON.stringify([mcpSignInKey(environmentId, input), input.noticeAt]));
  const withShellReceipt =
    <I, A, E, R2>(execute: (input: I) => Effect.Effect<A, E, R2>) =>
    (input: I, registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
      withCommandDispatch(execute(input), (session) => ({
        session,
        history: registry.get(commandHistoryAtom(environmentId)),
      }));

  const sent = {
    armTitleRegeneration: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:regenerate-title",
      execute: withShellReceipt(armTitleRegeneration),
      scheduler,
      concurrency,
    }),

    create: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:create",
      execute: createThread,
      scheduler,
      concurrency,
    }),
    delete: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:delete",
      execute: withShellReceipt(deleteThread),
      scheduler,
      concurrency,
    }),
    closeGuestShare: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:close-guest-share",
      execute: closeGuestShare,
      scheduler,
      concurrency,
    }),
    resolveGuestMessage: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:resolve-guest-message",
      execute: resolveGuestMessage,
      scheduler,
      concurrency,
    }),
    archive: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:archive",
      execute: withShellReceipt(archiveThread),
      scheduler,
      concurrency,
    }),
    unarchive: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unarchive",
      execute: unarchiveThread,
      scheduler,
      concurrency,
    }),
    settle: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:settle",
      execute: withShellReceipt(settleThread),
      scheduler,
      concurrency,
    }),
    unsettle: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unsettle",
      execute: withShellReceipt(unsettleThread),
      scheduler,
      concurrency,
    }),
    snooze: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:snooze",
      execute: withShellReceipt(snoozeThread),
      scheduler,
      concurrency,
    }),
    unsnooze: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unsnooze",
      execute: withShellReceipt(unsnoozeThread),
      scheduler,
      concurrency,
    }),
    pin: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:pin",
      execute: withShellReceipt(pinThread),
      scheduler,
      concurrency,
    }),
    unpin: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unpin",
      execute: withShellReceipt(unpinThread),
      scheduler,
      concurrency,
    }),
    reorderPin: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:reorder-pin",
      execute: withShellReceipt(reorderPinnedThread),
      scheduler,
      concurrency,
    }),
    setAutoSettle: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:set-auto-settle",
      execute: withShellReceipt(setThreadAutoSettle),
      scheduler,
      concurrency,
    }),
    reorderActive: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:reorder-active",
      execute: withShellReceipt(reorderActiveThread),
      scheduler,
      concurrency,
    }),
    visit: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:visit",
      execute: visitThread,
      scheduler,
      concurrency,
    }),
    markUnread: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:mark-unread",
      execute: withShellReceipt(markThreadUnread),
      scheduler,
      concurrency,
    }),
    updateMetadata: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:update-metadata",
      execute: withShellReceipt(updateThreadMetadata),
      scheduler,
      concurrency,
    }),
    linkPullRequest: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:link-pull-request",
      execute: linkThreadPullRequest,
      scheduler,
      concurrency,
    }),
    unlinkPullRequest: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unlink-pull-request",
      execute: unlinkThreadPullRequest,
      scheduler,
      concurrency,
    }),
    watchPullRequest: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:watch-pull-request",
      execute: watchThreadPullRequest,
      scheduler,
      concurrency,
    }),
    setPullRequestAutoMergeSettle: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:commands:thread:set-pull-request-auto-merge-settle",
      tag: WS_METHODS.pullRequestsSetAutoMergeSettle,
    }),
    setModelSelection: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:set-model-selection",
      execute: withShellReceipt(
        (input: UpdateThreadMetadataInput & { readonly modelSelection: ModelSelection }) =>
          updateThreadMetadata(input),
      ),
      scheduler,
      concurrency,
    }),
    linkIssue: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:link-issue",
      execute: linkThreadIssue,
      scheduler,
      concurrency,
    }),
    unlinkIssue: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unlink-issue",
      execute: unlinkThreadIssue,
      scheduler,
      concurrency,
    }),
    setRuntimeMode: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:set-runtime-mode",
      execute: setThreadRuntimeMode,
      scheduler,
      concurrency,
    }),
    setInteractionMode: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:set-interaction-mode",
      execute: setThreadInteractionMode,
      scheduler,
      concurrency,
    }),
    setGroup: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:set-group",
      execute: withShellReceipt(setThreadGroup),
      scheduler,
      concurrency,
    }),
    setToolOverrides: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:set-tool-overrides",
      execute: setThreadToolOverrides,
      scheduler,
      concurrency,
    }),
    startTurn: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:start-turn",
      execute: (input: StartThreadTurnInput, registry, environmentId) => {
        const language = getLanguage?.(registry);
        const sideChat =
          language !== undefined &&
          input.bootstrap === undefined &&
          registry
            .get(snapshotAtom(environmentId))
            ?.threads.some((thread) => thread.id === input.threadId && thread.lineage.sideChat);
        return startThreadTurn(
          language === undefined || sideChat
            ? input
            : {
                ...input,
                message: {
                  ...input.message,
                  context: {
                    version: 1,
                    records: [],
                    ...input.message.context,
                    sourceControlLanguage: language,
                  },
                },
              },
        );
      },
      scheduler,
      concurrency,
    }),
    interruptTurn: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:interrupt-turn",
      execute: interruptTurn,
      scheduler,
      concurrency,
    }),
    respondToApproval: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:respond-to-approval",
      execute: respondToThreadApproval,
      scheduler,
      concurrency,
    }),
    respondToUserInput: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:respond-to-user-input",
      execute: respondToThreadUserInput,
      scheduler,
      concurrency,
    }),
    dismissUserInput: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:dismiss-user-input",
      execute: dismissThreadUserInput,
      scheduler,
      concurrency,
    }),
    revertCheckpoint: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:revert-checkpoint",
      execute: revertThreadCheckpoint,
      scheduler,
      concurrency,
    }),
    stopSession: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:stop-session",
      execute: stopThreadSession,
      scheduler,
      concurrency,
    }),
    forkFromRun: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:fork-from-run",
      execute: forkThreadFromRun,
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.workspaceThreadId ?? input.sourceThreadId]),
      },
    }),
    forkSideChat: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:fork-side-chat",
      execute: forkSideChat,
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.sourceThreadId]),
      },
    }),
    continueSideChat: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:continue-side-chat",
      execute: continueSideChat,
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.sourceThreadId]),
      },
    }),
    forkToWorktree: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:fork-to-worktree",
      execute: forkThreadToWorktree,
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.workspaceThreadId ?? input.sourceThreadId]),
      },
    }),
    mergeBack: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:merge-back",
      execute: mergeThreadBack,
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.sourceThreadId, input.targetThreadId]),
      },
    }),
    resumeThreadQueue: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:resume-queue",
      execute: resumeThreadQueue,
      scheduler,
      concurrency,
    }),
    promoteQueuedRun: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:promote-queued-run",
      execute: promoteQueuedRun,
      scheduler,
      concurrency,
    }),
    cancelQueuedRun: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:cancel-queued-run",
      execute: cancelQueuedRun,
      scheduler,
      concurrency,
    }),
    reorderQueuedRun: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:reorder-queued-run",
      execute: reorderQueuedRun,
      scheduler,
      concurrency,
    }),
    retryWorkspacePreparation: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:retry-workspace-preparation",
      execute: retryWorkspacePreparation,
      scheduler,
      concurrency,
    }),
    editQueuedRun: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:edit-queued-run",
      execute: editQueuedRun,
      scheduler,
      concurrency,
    }),
    loadEarlierHistory: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:load-earlier-history",
      execute: loadEarlierHistory,
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          `history:${JSON.stringify([environmentId, input.threadId])}`,
      },
    }),
    uploadFeedback: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:commands:thread:upload-feedback",
      tag: WS_METHODS.providerUploadFeedback,
      scheduler,
      concurrency,
    }),
    // Outside the thread's queue: finishing can wait on the agent, and messages must not.
    mcpSignInStart: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:commands:thread:mcp-sign-in-start",
      tag: WS_METHODS.providerMcpSignInStart,
      onSuccess: ({ environmentId, input }, registry, result) =>
        Effect.sync(() => {
          if (result.signedInAt !== null) {
            markMcpSignedIn(registry, environmentId, input, result.signedInAt);
          }
        }),
    }),
    mcpSignInComplete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:commands:thread:mcp-sign-in-complete",
      tag: WS_METHODS.providerMcpSignInComplete,
      onSuccess: ({ environmentId, input }, registry, result) =>
        Effect.sync(() => {
          markMcpSignedIn(registry, environmentId, input, result.signedInAt);
          // A gateway sign-in from a thread changes the server's state and icon too.
          bumpMcpGatewayRevision(registry, environmentId);
        }),
    }),
  };
  const commands = {
    ...sent,
    delete: rowAction(sent.delete),
    archive: rowAction(sent.archive),
    unarchive: rowAction(sent.unarchive),
    settle: rowAction(sent.settle),
    unsettle: rowAction(sent.unsettle),
    snooze: rowAction(sent.snooze),
    unsnooze: rowAction(sent.unsnooze),
    pin: rowAction(sent.pin),
    unpin: rowAction(sent.unpin),
  };
  const triage = createThreadTriageOutbox({
    runtime,
    sourceSnapshotAtom: snapshotAtom,
    shellStatusAtom,
    apply: (thread, action, queuedAt) =>
      action.type === "settle"
        ? applySettle(thread, queuedAt, false)
        : applySnooze(thread, action.snoozedUntil, queuedAt, false),
    send: (registry, { environmentId, threadId, commandId, action }) =>
      action.type === "settle"
        ? settle.run(registry, { environmentId, input: { threadId, commandId } })
        : snooze.run(registry, {
            environmentId,
            input: { threadId, commandId, snoozedUntil: action.snoozedUntil },
          }),
    readFamily: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:commands:thread:read-family",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
    }),
  });
  const optimistic = createOptimisticThreadLifecycle(triage.snapshotAtom, commandHistoryAtom);
  /**
   * Shows `apply` before the reply. A dropped connection interrupts the request, and callers say
   * nothing about an interrupt. Here the row goes back, so it fails with a reason.
   */
  const early = <Input extends { readonly threadId: ThreadId }, CE>(
    command: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: Input },
      ShellCommandReceipt,
      CE
    >,
    apply: (
      thread: OrchestrationV2ThreadShell,
      input: NoInfer<Input>,
      now: DateTime.Utc,
      accepted: boolean,
    ) => OrchestrationV2ThreadShell,
  ) => {
    const { label, run } = optimistic.wrap(command, apply);
    return {
      label,
      run: (
        registry: AtomRegistry.AtomRegistry,
        target: { readonly environmentId: EnvironmentId; readonly input: Input },
      ) =>
        run(registry, target).pipe(
          Effect.catchCauseIf(
            (cause) => isLostTransportCause(cause),
            () =>
              Effect.fail(
                new EnvironmentRpcUnavailableError({
                  environmentId: target.environmentId,
                  ...translatableMessage(msg("The connection dropped before this finished.")),
                }),
              ),
          ),
        ),
    };
  };
  const renameMetadata = early(commands.updateMetadata, applyRename);
  const settle = optimistic.wrap(commands.settle, (thread, _input, now, accepted) =>
    applySettle(thread, now, accepted),
  );
  const snooze = optimistic.wrap(commands.snooze, (thread, input, now, accepted) =>
    applySnooze(thread, input.snoozedUntil, now, accepted),
  );
  const disconnectedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const connection = AsyncResult.getOrElse(
        get(environmentConnectionAtom(runtime, environmentId)),
        () => null,
      );
      return connection !== null && connectionProjectionPhase(connection[0]) === "disconnected";
    }),
  );
  const regenerateTitle = {
    label: commands.armTitleRegeneration.label,
    run: (
      registry: AtomRegistry.AtomRegistry,
      target: { readonly environmentId: EnvironmentId; readonly input: { threadId: ThreadId } },
    ) =>
      commands.armTitleRegeneration.run(registry, target).pipe(
        Effect.flatMap(({ dispatched, value }) =>
          waitForTitleRegenerationOutcome(
            registry,
            {
              snapshot: snapshotAtom(target.environmentId),
              disconnected: disconnectedAtom(target.environmentId),
              historyInvalidated: Atom.make((get) =>
                shellCommandHistoryInvalidated(
                  dispatched,
                  get(commandHistoryAtom(target.environmentId)),
                ),
              ),
            },
            { threadId: target.input.threadId, ...value },
          ),
        ),
      ),
  };
  return {
    ...commands,
    regenerateTitle,
    rowActionsAtom,
    mcpSignedInAtom,
    snapshotAtom: optimistic.snapshotAtom,
    pendingThreadIdsAtom: optimistic.pendingThreadIdsAtom,
    pendingSyncAtom: triage.pendingSyncAtom,
    // Queued inside the optimistic update, so it stays shown until the queued entry replaces it.
    settle: optimistic.wrap(
      triage.queueWhenOffline(commands.settle, () => ({ type: "settle" as const })),
      (thread, _input, now, accepted) => applySettle(thread, now, accepted),
    ),
    unsettle: triage.cancelQueued(
      optimistic.wrap(commands.unsettle, (thread, input, now) => ({
        ...thread,
        settledOverride: input.reason === "user" ? "active" : null,
        settledAt: null,
        unsettledAt:
          thread.settledOverride === "active"
            ? (thread.unsettledAt ?? null)
            : input.restoreUnsettledAt === undefined
              ? now
              : input.restoreUnsettledAt === null
                ? null
                : DateTime.makeUnsafe(input.restoreUnsettledAt),
      })),
      "settle",
    ),
    snooze: optimistic.wrap(
      triage.queueWhenOffline(commands.snooze, (input) => ({
        type: "snooze" as const,
        snoozedUntil: input.snoozedUntil,
      })),
      (thread, input, now, accepted) => applySnooze(thread, input.snoozedUntil, now, accepted),
    ),
    unsnooze: triage.cancelQueued(
      optimistic.wrap(commands.unsnooze, (thread) => ({
        ...thread,
        snoozedUntil: null,
        snoozedAt: null,
      })),
      "snooze",
    ),
    setAutoSettle: optimistic.wrap(commands.setAutoSettle, (thread, input, now) => ({
      ...thread,
      autoSettleDisabledAt: input.enabled ? null : (thread.autoSettleDisabledAt ?? now),
    })),
    pin: optimistic.wrap(commands.pin, (thread, input, now) => ({
      ...thread,
      pinnedAt: thread.pinnedAt ?? now,
      pinOrderKey: thread.pinnedAt == null ? (input.orderKey ?? null) : thread.pinOrderKey,
      ...(thread.settledOverride === "settled"
        ? {
            settledOverride: "active" as const,
            settledAt: null,
            unsettledAt: now,
          }
        : {}),
      snoozedUntil: null,
      snoozedAt: null,
    })),
    unpin: optimistic.wrap(commands.unpin, (thread) => ({
      ...thread,
      pinnedAt: null,
      pinOrderKey: null,
    })),
    reorderPin: optimistic.wrap(commands.reorderPin, (thread, input) => ({
      ...thread,
      pinOrderKey: input.orderKey,
    })),
    reorderActive: optimistic.wrap(commands.reorderActive, (thread, input, now) => ({
      ...thread,
      activeOrderKey: input.orderKey,
      activeOrderAt: now,
    })),
    // A new title shows until the server publishes it; other metadata is sent as before.
    updateMetadata: {
      label: commands.updateMetadata.label,
      run: (
        registry: AtomRegistry.AtomRegistry,
        target: {
          readonly environmentId: EnvironmentId;
          readonly input: UpdateThreadMetadataInput;
        },
      ) =>
        target.input.title === undefined
          ? commands.updateMetadata.run(registry, target).pipe(Effect.map(({ value }) => value))
          : renameMetadata.run(registry, target),
    },
    // Shown at once, so a composer that releases its accepted pick keeps showing it.
    setModelSelection: optimistic.wrap(commands.setModelSelection, (thread, input) => ({
      ...thread,
      modelSelection: input.modelSelection,
    })),
    markUnread: early(commands.markUnread, applyMarkUnread),
    setGroup: early(commands.setGroup, applySetGroup),
    archive: early(commands.archive, applyArchive),
    delete: early(commands.delete, applyDelete),
  };
}
