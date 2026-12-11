import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { canSnooze, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  type ScopedThreadRef,
  ThreadId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { isSameOrInsideProjectPath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg, part, plural } from "gt-react";
import { useRouter } from "@tanstack/react-router";

import {
  deleteSelectedThreadEntries,
  getFallbackThreadIdAfterDelete,
  pinOrderKeyBetween,
} from "../components/Sidebar.logic";
import { useComposerDraftStore } from "../composerDraftStore";
import {
  environmentSession,
  readEnvironmentScope,
  readEnvironmentScopeDenied,
} from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { orchestrationEnvironment } from "../state/orchestration";
import { projectEnvironment } from "../state/projects";
import { threadEnvironment } from "../state/threads";
import { vcsEnvironment } from "../state/vcs";
import { useNewThreadHandler } from "./useHandleNewThread";
import { refreshArchivedThreadsForEnvironment } from "../lib/archivedThreadsState";
import { releaseComposerDraftUploads } from "../lib/composerDraftUploads";
import { announce } from "../lib/announce";
import { getActiveLocale, m } from "../i18n/messages";
import { readLocalApi } from "../localApi";
import { requestConfirmDialogChoice } from "../confirmDialog";
import {
  readDelegatedUnderParent,
  readEnvironmentServerConfigLoaded,
  readEnvironmentSupportsAutoSettleOptOut,
  readEnvironmentThreadRefs,
  readProject,
  readProjects,
  readThreadShell,
  readThreadShells,
  waitForThreadShell,
} from "../state/entities";
import { useUiStateStore } from "../uiStateStore";
import { useDiffPanelStore } from "../diffPanelStore";
import { usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { clearThreadPreviewState } from "../previewStateStore";
import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { removeThreadDetailsExpanded } from "../threadDetailsExpandedStore";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../threadRoutes";
import { formatWorktreePathForDisplay } from "../worktreeCleanup";
import type { ThreadShell } from "../types";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useClientSettings } from "./useSettings";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { showThreadUndoNotice } from "./showThreadUndoNotice";
import { useAtomCommand } from "../state/use-atom-command";
import { threadTriagePermitted, useOrchestrationCommand } from "../state/use-orchestration-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

export class ThreadArchiveBlockedError extends Schema.TaggedError<ThreadArchiveBlockedError>()(
  "ThreadArchiveBlockedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(msg("Cannot archive while the provider is active."));
  }
}

export class ThreadSettlementUnsupportedError extends Schema.TaggedError<ThreadSettlementUnsupportedError>()(
  "ThreadSettlementUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(
      msg(
        "This environment's server does not support settling yet. Update the server to use Settle.",
      ),
    );
  }
}

export class ThreadSnoozeUnsupportedError extends Schema.TaggedError<ThreadSnoozeUnsupportedError>()(
  "ThreadSnoozeUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(
      msg(
        "This environment's server does not support snoozing yet. Update the server to use Snooze.",
      ),
    );
  }
}

export class ThreadSnoozeBlockedError extends Schema.TaggedError<ThreadSnoozeBlockedError>()(
  "ThreadSnoozeBlockedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(
      msg("This thread is waiting on you. Respond to the pending request before snoozing it."),
    );
  }
}

function topOfPinnedRunOrderKey(): string | undefined {
  let firstKey: string | null = null;
  for (const shell of readThreadShells()) {
    if (shell.pinnedAt == null || shell.pinOrderKey == null) continue;
    if (firstKey === null || shell.pinOrderKey < firstKey) firstKey = shell.pinOrderKey;
  }
  return pinOrderKeyBetween(null, firstKey) ?? undefined;
}

export class ThreadAutoSettleOptOutUnsupportedError extends Schema.TaggedError<ThreadAutoSettleOptOutUnsupportedError>()(
  "ThreadAutoSettleOptOutUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(
      msg(
        "This environment's server does not support turning auto-settle off per thread yet. Update the server to use it.",
      ),
    );
  }
}

export class ThreadPinningUnsupportedError extends Schema.TaggedError<ThreadPinningUnsupportedError>()(
  "ThreadPinningUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(
      msg("This environment's server does not support pinning yet. Update the server to use Pin."),
    );
  }
}

export class ThreadPinReorderUnsupportedError extends Schema.TaggedError<ThreadPinReorderUnsupportedError>()(
  "ThreadPinReorderUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(
      msg(
        "This environment's server does not support reordering pinned threads yet. Update the server to reorder pins.",
      ),
    );
  }
}

export class ThreadActiveReorderUnsupportedError extends Schema.TaggedError<ThreadActiveReorderUnsupportedError>()(
  "ThreadActiveReorderUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return m(msg("Update this environment's server to reorder active threads."));
  }
}

async function requestThreadUnpinConfirmation(input: {
  enabled: boolean;
  message: string;
  confirm: ((message: string) => Promise<boolean>) | null;
}) {
  const { confirm } = input;
  if (!input.enabled || confirm === null) {
    return AsyncResult.success(true);
  }

  return settlePromise(() => confirm(input.message));
}

export async function navigateAfterThreadDeletion(navigate: () => Promise<void>) {
  const result = await settlePromise(navigate);
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Thread deleted, but navigation failed")),
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      }),
    );
  }
}

function useMarkThreadUnread() {
  const markThreadUnreadMutation = useAtomCommand(threadEnvironment.markUnread, {
    reportFailure: false,
  });
  const markThreadUnreadLocal = useUiStateStore((state) => state.markThreadUnread);
  return (target: ScopedThreadRef) => {
    if (readEnvironmentServerConfigLoaded(target.environmentId)) {
      void markThreadUnreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      });
      return;
    }
    const thread = readThreadShell(target);
    markThreadUnreadLocal(scopedThreadKey(target), thread?.latestRun?.completedAt);
  };
}

export function useAcknowledgeThreadWoke() {
  const visitThreadMutation = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  return (target: ScopedThreadRef, wokeAt: string) => {
    if (readEnvironmentServerConfigLoaded(target.environmentId)) {
      void visitThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, visitedAt: wokeAt },
      });
      return;
    }
    markThreadVisited(scopedThreadKey(target), wokeAt);
  };
}

// These Undos restore a thread's place in the list, which archiving or deleting it ends.
const LIST_PLACEMENT_UNDO_KINDS = ["settle", "snooze", "pin"];

function expireThreadUndos(target: ScopedThreadRef, kinds: readonly string[]) {
  for (const kind of kinds) ThreadUndo.invalidate(kind, scopedThreadKey(target));
}

function clearDeletedThreadPanelState(ref: ScopedThreadRef) {
  clearThreadPreviewState(ref);
  useRightPanelStore.getState().removeThread(ref);
  useDiffPanelStore.getState().removeThread(ref);
  usePreviewMiniPlayerStore.getState().removeThread(ref);
  removeThreadDetailsExpanded(ref);
}

/** A No project thread that already has its own folder, on a server that can promote it. */
export function canTurnThreadIntoProject(threadRef: ScopedThreadRef): boolean {
  const thread = readThreadShell(threadRef);
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(threadRef.environmentId);
  if (!thread?.worktreePath || config?.environment.capabilities.threadProjectFromScratch !== true) {
    return false;
  }
  const project = readProject({
    environmentId: threadRef.environmentId,
    projectId: thread.projectId,
  });
  return project !== null && isScratchProject(project, config.scratchWorkspaceRoot);
}

/** Adds the side chats and subagents the server deletes with them, as Orchestrator.liveDeletionCascadeIds does. */
function addDeletionCascade(
  removedIds: Set<ThreadId>,
  threads: ReadonlyArray<Pick<ThreadShell, "id" | "lineage">>,
): Set<ThreadId> {
  for (const parentId of removedIds) {
    for (const { id, lineage } of threads) {
      if (
        lineage.parentThreadId === parentId &&
        (lineage.sideChat === true || lineage.relationshipToParent === "subagent")
      ) {
        removedIds.add(id);
      }
    }
  }
  return removedIds;
}

/** The threads on a worktree or in a folder inside it, since force-removing it takes their files. */
function threadIdsInWorktree(shells: ReadonlyArray<ThreadShell>, worktreePath: string) {
  return shells.flatMap(({ id, worktreePath: path }) =>
    path !== null && isSameOrInsideProjectPath(worktreePath, path) ? [id] : [],
  );
}

function hasProjectInWorktree(environmentId: EnvironmentId, worktreePath: string) {
  return readProjects().some(
    (project) =>
      project.environmentId === environmentId &&
      isSameOrInsideProjectPath(worktreePath, project.workspaceRoot),
  );
}

function threadIdsIn(threadKeys: Iterable<string>, environmentId: EnvironmentId) {
  return [...threadKeys].flatMap((threadKey) => {
    const ref = parseScopedThreadKey(threadKey);
    return ref?.environmentId === environmentId ? [ref.threadId] : [];
  });
}

/**
 * Gives every lookup `run` settles one shared 3 seconds. A lookup that fails or runs out of time
 * resolves to null, so the ones that finished keep their results.
 */
function withLookupDeadline<A>(
  run: (
    settle: <B>(lookup: (signal: AbortSignal) => Promise<B>) => Promise<B | null>,
  ) => Promise<A>,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), 3_000);
  const settle = <B>(lookup: (signal: AbortSignal) => Promise<B>) =>
    new Promise<B | null>((resolve) => {
      if (signal.aborted) return resolve(null);
      const onAbort = () => resolve(null);
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve()
        .then(() => lookup(signal))
        .then(resolve, () => resolve(null))
        .finally(() => signal.removeEventListener("abort", onAbort));
    });
  // Aborting also stops the lookups `run` no longer waits for.
  return run(settle).finally(() => {
    clearTimeout(timer);
    controller.abort();
  });
}

type WorktreeCandidate = {
  readonly environmentId: EnvironmentId;
  readonly worktreePath: string;
  /** The project root to run `git worktree remove` from. */
  readonly cwd: string;
  readonly displayName: string;
  /** Threads observed on this worktree before the dialog opened. */
  readonly occupantIds: ReadonlyArray<ThreadId>;
};

function worktreeCheckbox(worktrees: ReadonlyArray<WorktreeCandidate>) {
  const count = worktrees.length;
  if (count === 0) return undefined;
  if (count === 1) {
    return {
      label: m(msg`Also delete worktree "${{ name: worktrees[0]!.displayName }}"`),
      description: m(msg("No other thread uses it. Uncommitted changes in it are lost.")),
    };
  }
  return {
    label: m(
      msg`${plural(
        { count },
        {
          one: part`Also delete ${{ count }} worktree`,
          other: part`Also delete ${{ count }} worktrees`,
        },
      )}`,
    ),
    // The warning goes first so it starts visible above a long list of names.
    description: [
      m(msg("No other thread uses them. Uncommitted changes in them are lost.")),
      new Intl.ListFormat(getActiveLocale(), { type: "conjunction" }).format(
        worktrees.map(({ displayName }) => displayName),
      ),
    ].join("\n"),
  };
}

/** Threads with a delete confirmation or deletion running, across every caller of the hook. */
const threadKeysBeingDeleted = new Set<string>();
/** One set per running delete confirmation, collecting every thread any delete takes meanwhile. */
const activeRemovedKeySets = new Set<Set<string>>();

function threadOperationFailure(target: ScopedThreadRef) {
  return readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)
    ? null
    : AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            message: m(msg("This connection cannot change threads.")),
            requiredScope: AuthOrchestrationOperateScope,
          }),
        ),
      );
}

export function useThreadActions() {
  const archiveThreadMutation = useOrchestrationCommand(threadEnvironment.archive, {
    reportFailure: false,
  });
  const unarchiveThreadMutation = useOrchestrationCommand(threadEnvironment.unarchive, {
    reportFailure: false,
  });
  const deleteThreadMutation = useOrchestrationCommand(threadEnvironment.delete, {
    reportFailure: false,
  });
  const settleThreadMutation = useOrchestrationCommand(
    threadEnvironment.settle,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const unsettleThreadMutation = useOrchestrationCommand(
    threadEnvironment.unsettle,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const pinThreadMutation = useOrchestrationCommand(threadEnvironment.pin, {
    reportFailure: false,
  });
  const unpinThreadMutation = useOrchestrationCommand(threadEnvironment.unpin, {
    reportFailure: false,
  });
  const setThreadAutoSettleMutation = useOrchestrationCommand(threadEnvironment.setAutoSettle, {
    reportFailure: false,
  });
  const reorderPinnedThreadMutation = useOrchestrationCommand(threadEnvironment.reorderPin, {
    reportFailure: false,
  });
  const reorderActiveThreadMutation = useOrchestrationCommand(threadEnvironment.reorderActive, {
    reportFailure: false,
  });
  const snoozeThreadMutation = useOrchestrationCommand(
    threadEnvironment.snooze,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const unsnoozeThreadMutation = useOrchestrationCommand(
    threadEnvironment.unsnooze,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const markThreadUnread = useMarkThreadUnread();
  const createProjectFromThread = useAtomCommand(projectEnvironment.createFromThread, {
    reportFailure: false,
  });
  const stopThreadSession = useOrchestrationCommand(threadEnvironment.stopSession);
  const removeWorktree = useAtomCommand(vcsEnvironment.removeWorktree, {
    reportFailure: false,
  });
  const loadSessionState = useAtomQueryRunner(environmentSession.sessionStateAtom, {
    reportFailure: false,
  });
  const loadWorktreeThreadIds = useAtomQueryRunner(orchestrationEnvironment.worktreeThreadIds, {
    reportFailure: false,
    refresh: true,
  });
  const loadThreadFamily = useAtomQueryRunner(orchestrationEnvironment.threadFamily, {
    reportFailure: false,
    refresh: true,
  });
  const refreshVcsStatus = useAtomCommand(vcsEnvironment.refreshStatus, {
    reportFailure: false,
  });
  const sidebarThreadSortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const confirmThreadDelete = useClientSettings((settings) => settings.confirmThreadDelete);
  const confirmThreadUnpin = useClientSettings((settings) => settings.confirmThreadUnpin);
  const clearComposerDraftForThread = useComposerDraftStore((store) => store.clearDraftThread);
  const clearProjectDraftThreadById = useComposerDraftStore(
    (store) => store.clearProjectDraftThreadById,
  );
  const clearTerminalUiState = useTerminalUiStateStore((state) => state.clearTerminalUiState);
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();

  const resolveThreadTarget = (target: ScopedThreadRef) => {
    const thread = readThreadShell(target);
    if (!thread) {
      return null;
    }
    return {
      thread,
      threadRef: target,
    };
  };
  const getCurrentRouteThreadRef = () => {
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    return resolveThreadRouteRef(currentRouteParams);
  };

  const unarchiveThread = async (target: ScopedThreadRef, opts: { navigate?: boolean } = {}) => {
    ThreadUndo.invalidate("archive", scopedThreadKey(target));
    const requestingRouteHref = router.state.location.href;
    const result = await unarchiveThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag === "Failure") {
      return result;
    }
    refreshArchivedThreadsForEnvironment(target.environmentId);
    if (opts.navigate) {
      // The reply arrives before the shell stream, and the route sends an unlisted thread home.
      await waitForThreadShell(target);
      if (router.state.location.href !== requestingRouteHref) return result;
      return settlePromise(() =>
        router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(target),
        }),
      );
    }
    return result;
  };

  const archiveThread = async (target: ScopedThreadRef, opts: { onArchived?: () => void } = {}) => {
    const resolved = resolveThreadTarget(target);
    if (!resolved) return AsyncResult.success(undefined);
    const { thread, threadRef } = resolved;
    if (!threadRuntimeCanArchive(thread.runtime)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadArchiveBlockedError({
            environmentId: threadRef.environmentId,
            threadId: threadRef.threadId,
          }),
        ),
      );
    }

    const currentRouteThreadRef = getCurrentRouteThreadRef();
    const shouldNavigateToDraft =
      currentRouteThreadRef?.threadId === threadRef.threadId &&
      currentRouteThreadRef.environmentId === threadRef.environmentId;
    let navigatedDuringArchive = false;
    // The missing-thread redirect can replace this entry before the reply arrives; any other
    // history action while the archive is pending is the user's own choice, which must win.
    const stopWatchingHistory = router.history.subscribe(({ action }) => {
      if (action.type !== "REPLACE") navigatedDuringArchive = true;
    });
    const action = ThreadUndo.begin("archive", scopedThreadKey(threadRef));
    const archiveResult = await archiveThreadMutation({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }).finally(stopWatchingHistory);
    if (archiveResult._tag === "Failure") {
      action.finish();
      return archiveResult;
    }
    expireThreadUndos(threadRef, LIST_PLACEMENT_UNDO_KINDS);
    const wokeAt = threadWokeAt(thread, { now: new Date().toISOString() });
    if (wokeAt !== null) {
      markThreadVisited(scopedThreadKey(threadRef), wokeAt);
    }
    refreshArchivedThreadsForEnvironment(threadRef.environmentId);
    opts.onArchived?.();
    showThreadUndoNotice({
      action: "Archived",
      claim: action,
      undo: () => unarchiveThread(threadRef, { navigate: shouldNavigateToDraft }),
      failureTitle: m(msg("Failed to undo archive")),
    });

    if (shouldNavigateToDraft && !navigatedDuringArchive) {
      const navigationResult = await settlePromise(() =>
        handleNewThread(scopeProjectRef(thread.environmentId, thread.projectId)),
      );
      if (navigationResult._tag === "Failure") {
        return navigationResult;
      }
      return archiveResult;
    }

    return archiveResult;
  };

  const readEnvironmentShells = (environmentId: EnvironmentId) =>
    readEnvironmentThreadRefs(environmentId).flatMap((ref) => {
      const shell = readThreadShell(ref);
      return shell === null ? [] : [shell];
    });

  /**
   * The worktrees that deleting all of `targets` leaves unused as far as this client's threads show,
   * by environment. Leaves out worktrees `worktreeOnDelete` cleans up and environments that may not
   * remove worktrees or whose config, which says what `worktreeOnDelete` does, has not loaded.
   */
  const findWorktreeCandidates = (targets: ReadonlyArray<ScopedThreadRef>) => {
    const targetsByEnvironment = new Map<EnvironmentId, ScopedThreadRef[]>();
    for (const target of targets) {
      const refs = targetsByEnvironment.get(target.environmentId);
      if (refs) refs.push(target);
      else targetsByEnvironment.set(target.environmentId, [target]);
    }
    return [...targetsByEnvironment].flatMap(([environmentId, refs]) => {
      const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
      if (!config || readEnvironmentScopeDenied(environmentId, AuthSourceControlWriteScope)) {
        return [];
      }
      const shells = readEnvironmentShells(environmentId);
      const removedIds = addDeletionCascade(new Set(refs.map((ref) => ref.threadId)), shells);
      const worktrees = new Map<string, WorktreeCandidate>();
      for (const ref of refs) {
        const shell = readThreadShell(ref);
        const worktreePath = shell?.worktreePath?.trim();
        if (!shell || !worktreePath) continue;
        const pathKey = normalizeProjectPathForComparison(worktreePath);
        if (worktrees.has(pathKey)) continue;
        const occupantIds = threadIdsInWorktree(shells, worktreePath);
        if (occupantIds.some((id) => !removedIds.has(id))) continue;
        const project = readProject({ environmentId, projectId: shell.projectId });
        if (
          project === null ||
          isScratchProject(project, config.scratchWorkspaceRoot) ||
          resolveWorktreeCleanup(config.settings, shell.projectId).worktreeOnDelete ||
          hasProjectInWorktree(environmentId, worktreePath)
        ) {
          continue;
        }
        worktrees.set(pathKey, {
          environmentId,
          worktreePath,
          cwd: project.workspaceRoot,
          displayName: formatWorktreePathForDisplay(worktreePath),
          occupantIds,
        });
      }
      return worktrees.size === 0
        ? []
        : [
            {
              environmentId,
              refs,
              removedIds,
              shellThreadFamilies: config.shellThreadFamilies === true,
              worktrees: [...worktrees.values()],
            },
          ];
    });
  };

  /**
   * Returns one environment's candidates the server confirms no other thread uses. Drops them all
   * when this client may not remove worktrees there, or when a lookup fails or runs out of time.
   */
  const checkWorktreeCandidates = ({
    environmentId,
    refs,
    removedIds,
    shellThreadFamilies,
    worktrees,
  }: ReturnType<typeof findWorktreeCandidates>[number]) =>
    withLookupDeadline(async (settle) => {
      // A shell that leaves idle subagent children out cannot prove nobody else uses the
      // worktree, so the server's lists decide. A failed read (null) keeps the worktree.
      const occupiedLookup = Promise.all(
        worktrees.map(async (worktree) => {
          if (!shellThreadFamilies) return { worktree, threadIds: [] };
          const result = await settle((signal) =>
            loadWorktreeThreadIds(
              { environmentId, input: { worktreePath: worktree.worktreePath } },
              { signal },
            ),
          );
          return {
            worktree,
            threadIds: result?._tag === "Success" ? result.value.threadIds : null,
          };
        }),
      );
      const session = await settle((signal) => loadSessionState(environmentId, { signal }));
      if (
        session?._tag !== "Success" ||
        !sessionGrantsScope(session.value, AuthSourceControlWriteScope)
      ) {
        return [];
      }
      const occupied = await occupiedLookup;
      // Only an occupant the shells don't account for, such as an idle subagent, needs the families.
      if (occupied.some(({ threadIds }) => threadIds?.some((id) => !removedIds.has(id)))) {
        // Asks by a selected thread, as the server may no longer list a deleted root.
        const familyThreadIds = new Map(
          refs.map(
            (ref) =>
              [readThreadShell(ref)?.lineage.rootThreadId ?? ref.threadId, ref.threadId] as const,
          ),
        );
        const families = await Promise.all(
          [...familyThreadIds.values()].map((threadId) =>
            settle((signal) =>
              loadThreadFamily({ environmentId, input: { threadId } }, { signal }),
            ),
          ),
        );
        addDeletionCascade(
          removedIds,
          families.flatMap((family) => (family?._tag === "Success" ? family.value.threads : [])),
        );
      }
      return occupied.flatMap(({ worktree, threadIds }) =>
        threadIds?.every((id) => removedIds.has(id)) ? [worktree] : [],
      );
    });

  const clearDeletedThreadLocalState = (ref: ScopedThreadRef) => {
    releaseComposerDraftUploads(ref);
    clearComposerDraftForThread(ref);
    clearTerminalUiState(ref);
    clearDeletedThreadPanelState(ref);
    expireThreadUndos(ref, [...LIST_PLACEMENT_UNDO_KINDS, "archive"]);
    for (const keys of activeRemovedKeySets) keys.add(scopedThreadKey(ref));
  };

  /**
   * Deletes without asking and leaves the thread's worktree alone. Never falls back to a thread in
   * `batchKeys` or one a running confirmation has seen deleted.
   */
  const deleteThread = async (target: ScopedThreadRef, batchKeys: ReadonlySet<string>) => {
    const permissionFailure = threadOperationFailure(target);
    if (permissionFailure) return permissionFailure;
    const resolved = resolveThreadTarget(target);
    if (!resolved) {
      let threads: ReadonlyArray<Pick<ThreadShell, "id" | "lineage">> = readEnvironmentShells(
        target.environmentId,
      );
      if (
        appAtomRegistry.get(environmentServerConfigsAtom).get(target.environmentId)
          ?.shellThreadFamilies
      ) {
        const family = await withLookupDeadline((settle) =>
          settle((signal) =>
            loadThreadFamily(
              { environmentId: target.environmentId, input: { threadId: target.threadId } },
              { signal },
            ),
          ),
        );
        if (family?._tag === "Success") threads = [...family.value.threads];
      }
      const result = await deleteThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      });
      if (result._tag === "Success") {
        for (const id of addDeletionCascade(new Set([target.threadId]), threads)) {
          clearDeletedThreadLocalState(scopeThreadRef(target.environmentId, id));
        }
        refreshArchivedThreadsForEnvironment(target.environmentId);
      }
      return result;
    }
    const { thread, threadRef } = resolved;
    const threads = readEnvironmentShells(threadRef.environmentId);

    if (thread.runtime !== null) {
      await stopThreadSession({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      });
    }

    const cascade = addDeletionCascade(new Set([threadRef.threadId]), threads);
    const deletedThreadIds = new Set([
      ...cascade,
      ...threadIdsIn(
        [...batchKeys, ...[...activeRemovedKeySets].flatMap((keys) => [...keys])],
        threadRef.environmentId,
      ),
    ]);
    const currentRouteThreadRef = getCurrentRouteThreadRef();
    // The delete also takes the side chats and subagents, so leave any of them that is on screen.
    const shouldNavigateToFallback =
      currentRouteThreadRef?.environmentId === threadRef.environmentId &&
      cascade.has(currentRouteThreadRef.threadId);
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads,
      deletedThreadId: threadRef.threadId,
      deletedThreadIds,
      sortOrder: sidebarThreadSortOrder,
      now: new Date().toISOString(),
      delegatedUnderParent: readDelegatedUnderParent(),
    });
    let navigatedDuringDelete = false;
    // The missing-thread redirect and the index draft replace this entry; any other history
    // action while the delete is pending is the user's own choice, which must win.
    const stopWatchingHistory = router.history.subscribe(({ action }) => {
      if (action.type !== "REPLACE") navigatedDuringDelete = true;
    });
    const deleteResult = await deleteThreadMutation({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }).finally(stopWatchingHistory);
    if (deleteResult._tag === "Failure") {
      return deleteResult;
    }
    refreshArchivedThreadsForEnvironment(threadRef.environmentId);
    for (const id of cascade) {
      clearDeletedThreadLocalState(scopeThreadRef(threadRef.environmentId, id));
    }
    clearProjectDraftThreadById(
      scopeProjectRef(threadRef.environmentId, thread.projectId),
      threadRef,
    );

    if (shouldNavigateToFallback && !navigatedDuringDelete) {
      const fallbackThread = fallbackThreadId
        ? readThreadShell(scopeThreadRef(threadRef.environmentId, fallbackThreadId))
        : null;
      await navigateAfterThreadDeletion(() =>
        fallbackThread
          ? router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(
                scopeThreadRef(fallbackThread.environmentId, fallbackThread.id),
              ),
              replace: true,
            })
          : router.navigate({ to: "/", replace: true }),
      );
    }

    return deleteResult;
  };

  /**
   * Resolves to whether no thread or project uses an approved worktree after the deletes.
   * Another thread may have joined it while the confirmation was open.
   */
  const approvedWorktreeUnused = async (
    { environmentId, worktreePath, occupantIds }: WorktreeCandidate,
    removedThreadKeys: ReadonlySet<string>,
  ) => {
    const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
    if (!config || hasProjectInWorktree(environmentId, worktreePath)) return false;
    if (config.shellThreadFamilies) {
      const occupants = await withLookupDeadline((settle) =>
        settle((signal) =>
          loadWorktreeThreadIds({ environmentId, input: { worktreePath } }, { signal }),
        ),
      );
      // The delete commits before it replies, so any thread still listed exists and uses it.
      return occupants?._tag === "Success" && occupants.value.threadIds.length === 0;
    }
    // A missing shell row does not prove a thread was deleted (it may have been archived), so
    // every pre-dialog occupant must have been deleted and no other active shell may remain on it.
    const removedIds = new Set(threadIdsIn(removedThreadKeys, environmentId));
    return (
      occupantIds.every((id) => removedIds.has(id)) &&
      !threadIdsInWorktree(readEnvironmentShells(environmentId), worktreePath).some(
        (id) => !removedIds.has(id),
      )
    );
  };

  /** Force-removes a worktree, resolving to whether it went. */
  const removeApprovedWorktree = async ({
    environmentId,
    worktreePath,
    cwd,
    displayName,
  }: WorktreeCandidate) => {
    const removeResult = readEnvironmentScope(environmentId, AuthSourceControlWriteScope)
      ? await removeWorktree({
          environmentId,
          input: { cwd, path: worktreePath, force: true },
        })
      : AsyncResult.failure(
          Cause.fail(
            new EnvironmentAuthorizationError({
              message: m(msg("This connection can no longer remove worktrees.")),
              requiredScope: AuthSourceControlWriteScope,
            }),
          ),
        );
    if (removeResult._tag === "Success") return true;
    reportWorktreeCleanupFailure(removeResult, { projectCwd: cwd, worktreePath }, (message) => ({
      title: m(msg("Failed to delete worktree")),
      description: m(msg`Could not remove ${{ path: displayName }}. ${{ message }}`),
    }));
    return false;
  };

  const reportWorktreeCleanupFailure = (
    failure: AsyncResult.Failure<unknown, unknown>,
    details: { projectCwd: string; worktreePath?: string },
    toast: (message: string) => { title: string; description: string },
  ) => {
    if (isAtomCommandInterrupted(failure)) return;
    const error = squashAtomCommandFailure(failure);
    console.error("Worktree cleanup failed after thread deletion", { ...details, error });
    toastManager.add(
      stackedThreadToast({
        type: "error",
        ...toast(thrownErrorMessage(error, m) ?? m(msg("An error occurred."))),
      }),
    );
  };

  const unsettleThread = async (target: ScopedThreadRef, restoreUnsettledAt?: string | null) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSettlementUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("settle", scopedThreadKey(target));
    // reason "user" pins active until real activity, suppressing auto-settle.
    return unsettleThreadMutation({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        reason: "user",
        ...(restoreUnsettledAt === undefined ? {} : { restoreUnsettledAt }),
      },
    });
  };

  const setThreadAutoSettle = async (target: ScopedThreadRef, enabled: boolean) => {
    if (!readEnvironmentSupportsAutoSettleOptOut(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadAutoSettleOptOutUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    return setThreadAutoSettleMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, enabled },
    });
  };

  const sendPin = async (target: ScopedThreadRef, opts: { orderKey?: string | null } = {}) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadPinningUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const orderKey =
      opts.orderKey === undefined ? topOfPinnedRunOrderKey() : (opts.orderKey ?? undefined);
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    // Pinning clears snooze, so older Settled or Snoozed undos would fight this pin.
    ThreadUndo.invalidate("settle", scopedThreadKey(target));
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    return pinThreadMutation({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        ...(orderKey !== undefined ? { orderKey } : {}),
      },
    });
  };

  const pinThread = async (target: ScopedThreadRef, opts: { orderKey?: string } = {}) => {
    const result = await sendPin(target, opts);
    if (result._tag === "Success") announce(m(msg("Pinned 1 thread")));
    return result;
  };

  const unpinThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadPinningUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const thread = readThreadShell(target);
    const undoPlan = ThreadUndo.planThreadUndo("unpin", thread);
    const action = ThreadUndo.begin("pin", scopedThreadKey(target));
    const result = await unpinThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag === "Success" && action.isCurrent()) {
      showThreadUndoNotice({
        action: "Unpinned",
        claim: action,
        undo: () => runUndoPlan(target, undoPlan),
        failureTitle: m(msg("Failed to undo unpin")),
      });
    } else {
      action.finish();
    }
    return result;
  };

  const settleThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSettlementUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const resolved = resolveThreadTarget(target);
    const nowIso = new Date().toISOString();
    const wokeAt = resolved ? threadWokeAt(resolved.thread, { now: nowIso }) : null;
    const undoPlan = ThreadUndo.planThreadUndo("settle", resolved?.thread);
    // An older unpin/snooze Undo would re-pin or re-snooze, and the server
    // treats either as a promotion that un-settles; settling supersedes them.
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    const action = ThreadUndo.begin("settle", scopedThreadKey(target));
    const result = await settleThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag !== "Success") {
      action.finish();
      return result;
    }
    if (wokeAt !== null) {
      markThreadVisited(scopedThreadKey(target), wokeAt);
    }
    showThreadUndoNotice({
      action: "Settled",
      claim: action,
      undo: () => runUndoPlan(target, undoPlan),
      failureTitle: m(msg("Failed to undo settle")),
    });
    return result;
  };

  const requestUnpinConfirmation = (message: string) => {
    const localApi = readLocalApi();
    return requestThreadUnpinConfirmation({
      enabled: confirmThreadUnpin,
      message,
      confirm: localApi ? (text) => localApi.dialogs.confirm(text) : null,
    });
  };

  /** Asks once for a whole group; pass the result to confirmAndUnpinThread for each member. */
  const requestThreadGroupUnpinConfirmation = (groupName: string) =>
    requestUnpinConfirmation(
      [
        m(msg`Unpin group "${{ name: groupName }}"?`),
        m(msg("This will move the group's threads out of your pinned section.")),
      ].join("\n"),
    );

  const confirmAndUnpinThread = async (
    target: ScopedThreadRef,
    confirmation?: ReturnType<typeof requestUnpinConfirmation>,
  ) => {
    const permissionFailure = threadOperationFailure(target);
    if (permissionFailure) return permissionFailure;
    const title = resolveThreadTarget(target)?.thread.title;
    const confirmationResult = await (confirmation ??
      requestUnpinConfirmation(
        [
          title === undefined
            ? m(msg('Unpin thread "this thread"?'))
            : m(msg`Unpin thread "${{ title }}"?`),
          m(msg("This will move the thread out of your pinned section.")),
        ].join("\n"),
      ));
    if (confirmationResult._tag === "Failure") {
      return confirmationResult;
    }
    if (!confirmationResult.value) {
      return AsyncResult.success(undefined);
    }
    return unpinThread(target);
  };

  const reorderPinnedThread = async (target: ScopedThreadRef, orderKey: string) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadPinReorderUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    return reorderPinnedThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey },
    });
  };

  const reorderActiveThread = async (target: ScopedThreadRef, orderKey: string) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadActiveReorderUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    return reorderActiveThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey },
    });
  };

  const unsnoozeThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSnoozeUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    return unsnoozeThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
  };

  const snoozeThread = async (target: ScopedThreadRef, snoozedUntil: string) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSnoozeUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const resolved = resolveThreadTarget(target);
    if (resolved && !canSnooze(resolved.thread, { now: new Date().toISOString() })) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSnoozeBlockedError({
            environmentId: resolved.threadRef.environmentId,
            threadId: resolved.threadRef.threadId,
          }),
        ),
      );
    }
    const action = ThreadUndo.begin("snooze", scopedThreadKey(target));
    const result = await snoozeThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil },
    });
    if (result._tag !== "Success") {
      action.finish();
      return result;
    }
    showThreadUndoNotice({
      action: "Snoozed",
      claim: action,
      undo: () => runUndoPlan(target, ThreadUndo.planThreadUndo("snooze")),
      failureTitle: m(msg("Failed to wake thread")),
    });
    return result;
  };

  const runUndoPlan = (target: ScopedThreadRef, plan: ThreadUndo.ThreadUndoPlan) => {
    let cancelledOnDevice = false;
    return ThreadUndo.executeThreadUndo(
      plan,
      async (step) => {
        if (
          cancelledOnDevice &&
          !ThreadUndo.restoresAfterDeviceCancel(step, readThreadShell(target))
        ) {
          return AsyncResult.success(undefined);
        }
        switch (step.action) {
          case "unsettle": {
            const result = await unsettleThread(target, step.restoreUnsettledAt);
            cancelledOnDevice =
              result._tag === "Success" && ThreadUndo.cancelledOnDevice(result.value);
            return result;
          }
          case "unsnooze":
            return unsnoozeThread(target);
          case "pin":
            return sendPin(target, step.orderKey === undefined ? {} : { orderKey: step.orderKey });
          case "reorderActive":
            return reorderActiveThread(target, step.orderKey);
          case "snooze":
            return snoozeThreadMutation({
              environmentId: target.environmentId,
              input: { threadId: target.threadId, snoozedUntil: step.snoozedUntil },
            });
        }
      },
      (result) => result._tag === "Success",
    );
  };

  const askAndDeleteThreads = async (
    targets: ReadonlyArray<ScopedThreadRef>,
    message: string,
    removedKeys: ReadonlySet<string>,
  ) => {
    const worktrees = (
      await Promise.all(findWorktreeCandidates(targets).map(checkWorktreeCandidates))
    ).flat();
    const checkbox = worktreeCheckbox(worktrees);
    // Without a dialog host, the confirmation setting alone decides, and the worktree stays.
    const choice = (confirmThreadDelete || checkbox
      ? await requestConfirmDialogChoice(message, {
          variant: "destructive",
          ...(checkbox ? { checkbox } : {}),
        })
      : undefined) ?? { confirmed: !confirmThreadDelete, checked: false };
    if (!choice.confirmed) return null;
    const entries = targets.map((target) => ({ target, threadKey: scopedThreadKey(target) }));
    const batchKeys = new Set(entries.map(({ threadKey }) => threadKey));
    const deletion = await deleteSelectedThreadEntries({
      entries,
      delete: async ({ target, threadKey }) => {
        // Another delete, such as its parent's, took it while the dialog was open.
        if (!removedKeys.has(threadKey)) return deleteThread(target, batchKeys);
        return AsyncResult.success(undefined);
      },
    });
    if (!choice.checked || deletion.deletedThreadKeys.size === 0) return deletion;
    // Git locks the repository while it removes a worktree, so these go one at a time,
    // deepest paths first so removing an outer worktree never breaks removing a nested one.
    // Each is rechecked just before its removal, as a thread may join it while earlier ones go.
    const refreshes = new Map<string, WorktreeCandidate>();
    for (const worktree of worktrees.toSorted(
      (a, b) => b.worktreePath.length - a.worktreePath.length,
    )) {
      if (!(await approvedWorktreeUnused(worktree, removedKeys))) continue;
      if (await removeApprovedWorktree(worktree)) {
        refreshes.set(`${worktree.environmentId}\0${worktree.cwd}`, worktree);
      }
    }
    for (const { environmentId, cwd } of refreshes.values()) {
      const result = await refreshVcsStatus({ environmentId, input: { cwd } });
      if (result._tag === "Failure") {
        reportWorktreeCleanupFailure(result, { projectCwd: cwd }, (message) => ({
          title: m(msg("Worktree deleted, but Git status refresh failed")),
          description: message,
        }));
      }
    }
    return deletion;
  };

  /**
   * Asks once before deleting `targets` in order, offering to remove the worktrees they leave
   * unused after every delete. Skips threads another delete owns, and resolves to null on cancel or
   * when another delete owns every target. Tracks deleted keys explicitly because a missing shell
   * row does not prove a thread was deleted.
   */
  const confirmThreadDeletion = (
    targets: ReadonlyArray<ScopedThreadRef>,
    formatMessage: (count: number) => string,
  ) => {
    const claimed = new Map<string, ScopedThreadRef>();
    for (const target of targets) {
      const key = scopedThreadKey(target);
      if (!threadKeysBeingDeleted.has(key)) claimed.set(key, target);
    }
    if (claimed.size === 0) return Promise.resolve(null);
    const message = formatMessage(claimed.size);
    for (const key of claimed.keys()) threadKeysBeingDeleted.add(key);
    const removedKeys = new Set<string>();
    activeRemovedKeySets.add(removedKeys);
    return askAndDeleteThreads([...claimed.values()], message, removedKeys).finally(() => {
      for (const key of claimed.keys()) threadKeysBeingDeleted.delete(key);
      activeRemovedKeySets.delete(removedKeys);
    });
  };

  const confirmAndDeleteThread = async (target: ScopedThreadRef, knownTitle?: string) => {
    const permissionFailure = threadOperationFailure(target);
    if (permissionFailure) return permissionFailure;
    const title = readThreadShell(target)?.title ?? knownTitle ?? null;
    const deletion = await confirmThreadDeletion([target], () =>
      [
        title === null
          ? m(msg('Delete thread "this thread"?'))
          : m(msg`Delete thread "${{ title }}"?`),
        m(msg("This permanently clears conversation history for this thread.")),
      ].join("\n"),
    );
    return deletion?.firstFailure ?? AsyncResult.success(undefined);
  };

  return {
    archiveThread,
    unarchiveThread,
    confirmThreadDeletion,
    confirmAndDeleteThread,
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    confirmAndUnpinThread,
    requestThreadGroupUnpinConfirmation,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    setThreadAutoSettle,
    turnThreadIntoProject: (target: ScopedThreadRef) =>
      createProjectFromThread({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      }),
  };
}
