import {
  CommandId,
  type RunId,
  type ThreadId,
  type EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { translatableMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError, isLostTransportCause } from "../rpc/client.ts";
import { createOptimisticThreadLifecycle } from "./threadLifecycle.ts";
import { type EnvironmentShellState, shellCommandHistoryInvalidated } from "./environmentShells.ts";

import {
  type AtomCommand,
  createAtomCommandScheduler,
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  environmentConnectionAtom,
  provideAtomRuntime,
} from "./runtime.ts";
import { waitForTitleRegenerationOutcome } from "./threadTitleRegeneration.ts";
import {
  type InterruptThreadTurnInput,
  type StartThreadTurnInput,
  type UpdateThreadMetadataInput,
  archiveThread,
  closeGuestShare,
  resolveGuestMessage,
  cancelQueuedRun,
  confirmSideChatTurn,
  deleteThread,
  editQueuedRun,
  interruptThreadTurn,
  forkSideChat,
  forkThreadFromRun,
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
  assignThreadCaptain,
  setThreadCaptain,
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
  visitThread,
  withCommandDispatch,
  watchThreadPullRequest,
} from "../operations/commands.ts";
import { connectionProjectionPhase } from "../connection/model.ts";
import type { EnvironmentNotRegisteredError, EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as EnvironmentThreads from "./environmentThreads.ts";
import * as ThreadCommandQueue from "./threadCommandQueue.ts";
import * as ThreadShellUpdates from "./threadShellUpdates.ts";
import { bumpMcpGatewayRevision } from "./mcpGatewayRevision.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

export type LoadEarlierThreadHistoryInput = {
  readonly threadId: ThreadId;
  readonly throughEntryId?: string;
  readonly workAnchorId?: string;
  readonly detach?: boolean;
  readonly gapSeamItemId?: string;
  readonly throughStart?: boolean;
  readonly runId?: RunId | null;
};

export function createThreadEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry
    | EnvironmentThreads.EnvironmentThreads
    | ThreadCommandQueue.ThreadCommandQueue
    | SecureRandom.SecureRandom
    | R,
    E
  >,
  snapshotAtom: (environmentId: EnvironmentId) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  commandHistoryAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentShellState["commandHistory"]>,
) {
  const scheduler = createAtomCommandScheduler();
  type Target<Input> = { readonly environmentId: EnvironmentId; readonly input: Input };
  const inThreadOrder = <Input, A, CE>(
    command: AtomCommand<Target<Input>, A, CE>,
    threadOf: (input: Input) => ThreadId,
  ): AtomCommand<Target<Input>, A, CE | E> => ({
    label: command.label,
    run: (registry, target) =>
      ThreadCommandQueue.ThreadCommandQueue.use((queue) =>
        queue.serial(
          { environmentId: target.environmentId, threadId: threadOf(target.input) },
          command.run(registry, target),
        ),
      ).pipe(provideAtomRuntime(registry, runtime)),
  });
  type CommandServices =
    | EnvironmentSupervisor.EnvironmentSupervisor
    | EnvironmentRegistry
    | EnvironmentThreads.EnvironmentThreads
    | ThreadCommandQueue.ThreadCommandQueue
    | SecureRandom.SecureRandom
    | R;
  function threadCommand<Input extends { readonly threadId: ThreadId }, A, CE>(
    name: string,
    execute: (input: Input) => Effect.Effect<A, CE, CommandServices>,
  ): AtomCommand<Target<Input>, A, CE | E | EnvironmentNotRegisteredError>;
  function threadCommand<Input, A, CE>(
    name: string,
    execute: (input: Input) => Effect.Effect<A, CE, CommandServices>,
    threadOf: (input: Input) => ThreadId,
  ): AtomCommand<Target<Input>, A, CE | E | EnvironmentNotRegisteredError>;
  function threadCommand<Input, A, CE>(
    name: string,
    execute: (input: Input) => Effect.Effect<A, CE, CommandServices>,
    threadOf: (input: Input) => ThreadId = (input) => (input as { threadId: ThreadId }).threadId,
  ) {
    return inThreadOrder(
      createEnvironmentCommand(runtime, {
        label: `environment-data:commands:thread:${name}`,
        execute,
      }),
      threadOf,
    );
  }

  const startTurn = Effect.fn("ThreadCommands.startTurn")(function* (input: StartThreadTurnInput) {
    if (input.bootstrap || input.dispatchMode === "restart" || input.dispatchMode === "start")
      return yield* startThreadTurn(input);
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const threads = yield* EnvironmentThreads.EnvironmentThreads;
    const ref = { environmentId: supervisor.target.environmentId, threadId: input.threadId };
    // The run can arrive before its message. The mobile outbox drops its copy of the text on
    // release, so wait for both.
    const accepted = threads.changes(ref, { onlyIfOpen: true }).pipe(
      Stream.filter(
        (state) =>
          state.status === "live" &&
          Option.exists(state.data, (thread) => {
            // An explicit Queue send may have started already. Auto and Steer can restart a turn,
            // so only a queued run confirms them.
            const run = thread.runs.findLast(
              (run) =>
                run.userMessageId === input.message.messageId &&
                (input.dispatchMode === "queue" || run.status === "queued"),
            );
            return (
              run !== undefined &&
              thread.messages.some(
                (message) => message.id === run.userMessageId && message.runId === run.id,
              )
            );
          }),
      ),
      Stream.runHead,
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.never,
          onSome: ({ sequence }) => Effect.succeed({ sequence }),
        }),
      ),
    );
    // Session setup and attachment uploads finish before the thread can show the message.
    const sent = yield* Deferred.make<void>();
    // Detached: interrupting the request would cancel the host's work after the commit. Its own
    // timeout, or the environment closing, ends it.
    const dispatch = yield* startThreadTurn({
      ...input,
      onSent: () => {
        input.onSent?.();
        Deferred.doneUnsafe(sent, Effect.void);
      },
    }).pipe(Effect.forkDetach);
    return yield* Effect.raceFirst(
      Fiber.join(dispatch),
      Deferred.await(sent).pipe(Effect.andThen(accepted)),
    ).pipe(Effect.onInterrupt(() => Fiber.interrupt(dispatch)));
  });

  const loadEarlierHistory = Effect.fn("ThreadCommands.loadEarlierHistory")(function* (
    input: LoadEarlierThreadHistoryInput,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const threads = yield* EnvironmentThreads.EnvironmentThreads;
    return yield* threads.loadEarlier(
      { environmentId: supervisor.target.environmentId, threadId: input.threadId },
      {
        throughEntryId: input.throughEntryId,
        workAnchorId: input.workAnchorId,
        detach: input.detach,
        gapSeamItemId: input.gapSeamItemId,
        runId: input.runId,
        throughStart: input.throughStart,
      },
    );
  });

  const saveLatestPage = Effect.fn("ThreadCommands.saveLatestPage")(function* (input: {
    readonly threadId: ThreadId;
  }) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const threads = yield* EnvironmentThreads.EnvironmentThreads;
    yield* threads.saveLatestPage({
      environmentId: supervisor.target.environmentId,
      threadId: input.threadId,
    });
  });

  // Runs whether or not the server accepted the interrupt, so a stale cached item still
  // settles when Stop had nothing to interrupt; the interrupt's own failure still surfaces.
  // The repair is detached: its lookups must not hold the thread's serial command key, and
  // closing the thread cancels the repair, not the Stop that triggered it.
  const interruptTurn = Effect.fn("ThreadCommands.interruptTurn")(function* (
    input: InterruptThreadTurnInput,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const threads = yield* EnvironmentThreads.EnvironmentThreads;
    return yield* interruptThreadTurn(input).pipe(
      Effect.ensuring(
        threads
          .reconcilePendingWork({
            environmentId: supervisor.target.environmentId,
            threadId: input.threadId,
          })
          .pipe(Effect.forkDetach, Effect.asVoid),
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
  const sent = {
    armTitleRegeneration: threadCommand("regenerate-title", armTitleRegeneration),

    delete: threadCommand("delete", deleteThread),
    closeGuestShare: threadCommand("close-guest-share", closeGuestShare),
    resolveGuestMessage: threadCommand("resolve-guest-message", resolveGuestMessage),
    archive: threadCommand("archive", archiveThread),
    unarchive: threadCommand("unarchive", unarchiveThread),
    settle: threadCommand("settle", settleThread),
    unsettle: threadCommand("unsettle", unsettleThread),
    snooze: threadCommand("snooze", snoozeThread),
    unsnooze: threadCommand("unsnooze", unsnoozeThread),
    pin: threadCommand("pin", pinThread),
    unpin: threadCommand("unpin", unpinThread),
    reorderPin: threadCommand("reorder-pin", reorderPinnedThread),
    setAutoSettle: threadCommand("set-auto-settle", setThreadAutoSettle),
    reorderActive: threadCommand("reorder-active", reorderActiveThread),
    visit: threadCommand("visit", visitThread),
    markUnread: threadCommand("mark-unread", markThreadUnread),
    updateMetadata: threadCommand("update-metadata", updateThreadMetadata),
    linkPullRequest: threadCommand("link-pull-request", linkThreadPullRequest),
    unlinkPullRequest: threadCommand("unlink-pull-request", unlinkThreadPullRequest),
    watchPullRequest: threadCommand("watch-pull-request", watchThreadPullRequest),
    setModelSelection: threadCommand(
      "set-model-selection",
      (input: UpdateThreadMetadataInput & { readonly modelSelection: ModelSelection }) =>
        updateThreadMetadata(input),
    ),
    linkIssue: threadCommand("link-issue", linkThreadIssue),
    unlinkIssue: threadCommand("unlink-issue", unlinkThreadIssue),
    setGroup: threadCommand("set-group", setThreadGroup),
    setCaptain: threadCommand("set-captain", setThreadCaptain),
    assignCaptain: threadCommand("assign-captain", assignThreadCaptain),
    setRuntimeMode: threadCommand("set-runtime-mode", setThreadRuntimeMode),
    setInteractionMode: threadCommand("set-interaction-mode", setThreadInteractionMode),
    setToolOverrides: threadCommand("set-tool-overrides", setThreadToolOverrides),
    confirmSideChatTurn: threadCommand("confirm-side-chat-turn", confirmSideChatTurn),
    startTurn: threadCommand("start-turn", startTurn),
    interruptTurn: threadCommand("interrupt-turn", interruptTurn),
    respondToApproval: threadCommand("respond-to-approval", respondToThreadApproval),
    respondToUserInput: threadCommand("respond-to-user-input", respondToThreadUserInput),
    dismissUserInput: threadCommand("dismiss-user-input", dismissThreadUserInput),
    revertCheckpoint: threadCommand("revert-checkpoint", revertThreadCheckpoint),
    stopSession: threadCommand("stop-session", stopThreadSession),
    forkFromRun: threadCommand("fork-from-run", forkThreadFromRun, (input) => input.sourceThreadId),
    forkSideChat: threadCommand("fork-side-chat", forkSideChat, (input) => input.sourceThreadId),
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
    resumeThreadQueue: threadCommand("resume-queue", resumeThreadQueue),
    promoteQueuedRun: threadCommand("promote-queued-run", promoteQueuedRun),
    cancelQueuedRun: threadCommand("cancel-queued-run", cancelQueuedRun),
    reorderQueuedRun: threadCommand("reorder-queued-run", reorderQueuedRun),
    retryWorkspacePreparation: threadCommand(
      "retry-workspace-preparation",
      retryWorkspacePreparation,
    ),
    editQueuedRun: threadCommand("edit-queued-run", editQueuedRun),
    // One page at a time per environment, so a burst of finished threads cannot crowd the socket.
    saveLatestPage: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:save-latest-page",
      execute: saveLatestPage,
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId }) => `latest-page:${environmentId}`,
      },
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
    uploadFeedback: inThreadOrder(
      createEnvironmentRpcCommand(runtime, {
        label: "environment-data:commands:thread:upload-feedback",
        tag: WS_METHODS.providerUploadFeedback,
      }),
      (input) => input.threadId,
    ),
    // Outside the thread's queue: finishing can wait on the agent, and messages must not.
    /** On the captain's machine, for a thread on another one. */
    moveLinkedToCaptain: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:commands:move-linked-to-captain",
      tag: WS_METHODS.captainsMoveLinkedThread,
    }),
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
    setGroup: rowAction(sent.setGroup),
  };
  const optimistic = createOptimisticThreadLifecycle(runtime, snapshotAtom);
  /**
   * Shows `update` before the reply. A dropped connection interrupts the request, and callers say
   * nothing about an interrupt. Here the row goes back, so it fails with a reason.
   */
  const early = <
    Input extends { readonly threadId: ThreadId },
    A extends { readonly sequence: number },
    CE,
  >(
    command: AtomCommand<Target<Input>, A, CE>,
    update: (input: Input) => ThreadCommandQueue.ThreadShellUpdate,
  ) => {
    const { label, run } = optimistic.wrap(command, update);
    return {
      label,
      run: (registry: AtomRegistry.AtomRegistry, target: Target<Input>) =>
        run(registry, target).pipe(
          Effect.catchCauseIf(
            (cause) => isLostTransportCause(cause),
            () =>
              Effect.fail(
                new EnvironmentRpcUnavailableError({
                  environmentId: target.environmentId,
                  outcomeUnknown: true,
                  ...translatableMessage(msg("The connection dropped before this finished.")),
                }),
              ),
          ),
        ),
    };
  };
  const disconnectedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const connection = AsyncResult.getOrElse(
        get(environmentConnectionAtom(runtime, environmentId)),
        () => null,
      );
      return connection !== null && connectionProjectionPhase(connection[0]) === "disconnected";
    }),
  );
  const renameMetadata = early(commands.updateMetadata, ThreadShellUpdates.rename);
  const regenerateTitle = {
    label: commands.armTitleRegeneration.label,
    run: (
      registry: AtomRegistry.AtomRegistry,
      target: { readonly environmentId: EnvironmentId; readonly input: { threadId: ThreadId } },
    ) =>
      withCommandDispatch(commands.armTitleRegeneration.run(registry, target), (session) => ({
        session,
        history: registry.get(commandHistoryAtom(target.environmentId)),
      })).pipe(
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
    pendingSyncAtom: optimistic.pendingSyncAtom,
    // Queued inside the optimistic update, so it stays shown until the queued entry replaces it.
    settle: optimistic.wrap(
      optimistic.queueWhenOffline(commands.settle, () => ({ type: "settle" as const })),
      () => ThreadShellUpdates.settle,
    ),
    unsettle: optimistic.cancelQueued(
      optimistic.wrap(commands.unsettle, ThreadShellUpdates.unsettle),
      "settle",
    ),
    snooze: optimistic.wrap(
      optimistic.queueWhenOffline(commands.snooze, (input) => ({
        type: "snooze" as const,
        snoozedUntil: input.snoozedUntil,
      })),
      ThreadShellUpdates.snooze,
    ),
    unsnooze: optimistic.cancelQueued(
      optimistic.wrap(commands.unsnooze, () => ThreadShellUpdates.unsnooze),
      "snooze",
    ),
    setAutoSettle: optimistic.wrap(commands.setAutoSettle, ThreadShellUpdates.setAutoSettle),
    pin: optimistic.wrap(commands.pin, ThreadShellUpdates.pin),
    unpin: optimistic.wrap(commands.unpin, () => ThreadShellUpdates.unpin),
    reorderPin: optimistic.wrap(commands.reorderPin, ThreadShellUpdates.reorderPin),
    reorderActive: optimistic.wrap(commands.reorderActive, ThreadShellUpdates.reorderActive),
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
        (target.input.title === undefined ? commands.updateMetadata : renameMetadata).run(
          registry,
          target,
        ),
    },
    setModelSelection: optimistic.wrap(
      commands.setModelSelection,
      ThreadShellUpdates.setModelSelection,
    ),
    markUnread: early(commands.markUnread, () => ThreadShellUpdates.markUnread),
    setGroup: early(commands.setGroup, ThreadShellUpdates.setGroup),
    archive: early(commands.archive, () => ThreadShellUpdates.archive),
    delete: early(commands.delete, ThreadShellUpdates.remove),
  };
}

type StartTurnTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: StartThreadTurnInput;
};

// The host can finish a message's run before its dispatch reply arrives. An ended run proves the
// host took the message, so the send settles instead of holding the sender and the thread's queue.
export function settleTurnOnRunEnd<A, E>(
  startTurn: AtomCommand<StartTurnTarget, A, E>,
  threadStateAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadState>,
): AtomCommand<StartTurnTarget, A | { readonly sequence: number }, E> {
  return {
    label: startTurn.label,
    run: Effect.fn("ThreadCommands.settleTurnOnRunEnd")((registry, target) => {
      const dispatch = startTurn.run(registry, target);
      const { environmentId, input } = target;
      if (input.bootstrap) return dispatch;
      const { messageId } = input.message;
      const runEnded = AtomRegistry.toStream(
        registry,
        threadStateAtom({ environmentId, threadId: input.threadId }),
      ).pipe(
        Stream.filter((state) =>
          Option.exists(state.data, (thread) => {
            // A steer joins an existing run without replacing its initiating user message.
            const runId = thread.messages.findLast(
              (message) => message.id === messageId && message.role === "user",
            )?.runId;
            return thread.runs.some(
              (run) =>
                run.completedAt !== null && (run.userMessageId === messageId || run.id === runId),
            );
          }),
        ),
        Stream.runHead,
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.never,
            onSome: ({ sequence }) => Effect.succeed({ sequence }),
          }),
        ),
      );
      return Effect.raceFirst(dispatch, runEnded);
    }),
  };
}
