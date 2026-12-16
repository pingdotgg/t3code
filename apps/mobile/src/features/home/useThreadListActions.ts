import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "@t3tools/client-runtime/rpc";
import type { ThreadMoveDestination } from "../threads/threadOrder";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { showThreadUndoNotice } from "./thread-undo-notice";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Haptics from "expo-haptics";
import { type M, useMessages, msg, part, plural } from "gt-react-native";
import { useRef } from "react";

import { withThreadDismissal } from "./thread-dismissal";
import * as Dialog from "../../components/ui/Dialog";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { refreshArchivedThreadsForEnvironment } from "../archive/useArchivedThreadSnapshots";
import { pinOrderKeyBetween } from "@t3tools/client-runtime/state/thread-sort";
import { appAtomRegistry } from "../../state/atom-registry";
import { sandboxDisplayName } from "../../state/preferences";
import { environmentServerConfigsAtom } from "../../state/server";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { forgetDeletedSandboxEnvironment, isDeletedSandboxEnvironment } from "../../state/sandbox";
import { readEnvironmentScope, readEnvironmentScopeDenied } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { clearComposerDraft } from "../../state/use-composer-drafts";
import {
  environmentThreadShells,
  evictEnvironmentThreadCache,
  showLatestThreadRows,
  steadyNavigationThreadShellsAtom,
  steadyShellsHoldingAtom,
  threadEnvironment,
} from "../../state/threads";
import { queuedThreadKeysAtom } from "../../state/use-thread-outbox";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  beginPendingThreadOrder,
  getPendingThreadOrder,
  threadDropBusyAtom,
} from "../../state/thread-order";
import {
  createPendingThreadOrder,
  createThreadMovePlanner,
  threadDropLifecycle,
} from "../threads/threadOrder";
import { getThreadListOrderedSection } from "../threads/threadList";
import { threadCanArchive } from "./threadArchive";
import { resolveThreadTitleRename } from "../threads/thread-title-rename";
import {
  canWakeSandboxEnvironment,
  wakeSandboxEnvironmentForUnsettle,
} from "../sandboxes/wakeSandboxEnvironment";
import { useStableCallback } from "../../lib/useStableCallback";

const isEnvironmentRpcUnavailableError = Schema.is(EnvironmentRpcUnavailableError);

function isUnavailableUnsettleError(cause: Cause.Cause<unknown>): boolean {
  const error = Cause.squash(cause);
  return isEnvironmentRpcUnavailableError(error) || isRpcClientError(error);
}

function environmentConfigLoaded(environmentId: EnvironmentThreadShell["environmentId"]) {
  return appAtomRegistry.get(environmentServerConfigsAtom).has(environmentId);
}

function environmentSupportsAutoSettleOptOut(
  environmentId: EnvironmentThreadShell["environmentId"],
) {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadAutoSettleOptOut === true
  );
}

type ThreadListAction = "archive" | "unarchive" | "delete" | "settle" | "unsettle";

const ACTION_FAILURES: Record<ThreadListAction, string> = {
  archive: msg("The thread could not be archived."),
  unarchive: msg("The thread could not be unarchived."),
  delete: msg("The thread could not be deleted."),
  settle: msg("The thread could not be settled."),
  unsettle: msg("The thread could not be un-settled."),
};

function actionFailureMessage(action: ThreadListAction, cause: Cause.Cause<unknown>, m: M): string {
  const error = Cause.squash(cause);
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return m(ACTION_FAILURES[action]);
}

function selectionHaptic(): void {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
}

function actionFailureTitle(m: M, action: ThreadListAction): string {
  if (action === "archive") return m(msg("Could not archive thread"));
  if (action === "unarchive") return m(msg("Could not unarchive thread"));
  if (action === "settle") return m(msg("Could not settle thread"));
  if (action === "unsettle") return m(msg("Could not un-settle thread"));
  return m(msg("Could not delete thread"));
}

type ThreadOperationPermissionMode = "operate" | "triage" | "archiveOrDelete";

function resolvePermissionMode(
  mode: ThreadOperationPermissionMode | boolean,
): ThreadOperationPermissionMode {
  return mode === true ? "triage" : mode === false ? "operate" : mode;
}

/**
 * Settle, snooze and their undo queue while the environment is offline, so `triage` allows them
 * until the host has answered without the scope. Deleted sandboxes allow local archive/delete.
 */
function hasThreadOperationPermission(
  thread: EnvironmentThreadShell,
  mode: ThreadOperationPermissionMode | boolean = "operate",
): boolean {
  const permissionMode = resolvePermissionMode(mode);
  if (permissionMode === "archiveOrDelete" && isDeletedSandboxEnvironment(thread.environmentId)) {
    return true;
  }
  return permissionMode === "triage"
    ? !readEnvironmentScopeDenied(thread.environmentId, AuthOrchestrationOperateScope)
    : readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
}

function checkThreadOperationPermission(
  m: M,
  thread: EnvironmentThreadShell,
  title: string,
  mode: ThreadOperationPermissionMode | boolean = "operate",
): boolean {
  if (hasThreadOperationPermission(thread, mode)) {
    return true;
  }
  Dialog.alert(title, m(msg("This connection cannot change threads.")));
  return false;
}

function causeErrorText(cause: Cause.Cause<unknown>, fallback: string, m: M): string {
  const error = Cause.squash(cause);
  return error instanceof Error
    ? (errorDisplayMessage(error, m) ?? (error.message.trim() || fallback))
    : fallback;
}

function deduplicateLiveThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): EnvironmentThreadShell[] {
  const seen = new Set<string>();
  const result: EnvironmentThreadShell[] = [];
  for (const input of threads) {
    const thread = liveThread(input);
    const key = scopedThreadKey(thread.environmentId, thread.id);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(thread);
  }
  return result;
}

/**
 * The live row of a thread that a list passes to an action. A list can hold its rows back
 * from the server (`steadyNavigationThreadShellsAtom`), so its row can be older than the
 * client's data: an undo plan or a guard read from it would use replaced state.
 */
function liveThread(thread: EnvironmentThreadShell): EnvironmentThreadShell {
  return (
    appAtomRegistry
      .get(environmentThreadShells.threadShellsAtom)
      .find((row) => row.id === thread.id && row.environmentId === thread.environmentId) ?? thread
  );
}

function useThreadActionExecutor(
  onCompleted?: (action: ThreadListAction, thread: EnvironmentThreadShell) => void,
) {
  const m = useMessages();
  const archiveMutation = useAtomCommand(threadEnvironment.archive, { reportFailure: false });
  const unarchiveMutation = useAtomCommand(threadEnvironment.unarchive, { reportFailure: false });
  const deleteMutation = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const archiveLocalMutation = useAtomCommand(environmentShell.archiveLocalThread, {
    reportFailure: false,
  });
  const unarchiveLocalMutation = useAtomCommand(environmentShell.unarchiveLocalThread, {
    reportFailure: false,
  });
  const deleteLocalMutation = useAtomCommand(environmentShell.deleteLocalThread, {
    reportFailure: false,
  });
  const settleMutation = useAtomCommand(threadEnvironment.settle, { reportFailure: false });
  const unsettleMutation = useAtomCommand(threadEnvironment.unsettle, { reportFailure: false });
  const latestPendingActions = useRef(new Map<string, { readonly action: ThreadListAction }>());

  const executeAction = async (
    action: ThreadListAction,
    thread: EnvironmentThreadShell,
    onStarted?: () => void,
    restoreUnsettledAt?: string | null,
    onSucceeded?: (value: unknown) => void,
  ) => {
    const isLocalArchiveOrDelete =
      action === "archive" || action === "unarchive" || action === "delete";
    const permissionMode: ThreadOperationPermissionMode =
      action === "settle" || action === "unsettle"
        ? "triage"
        : isLocalArchiveOrDelete
          ? "archiveOrDelete"
          : "operate";
    if (!checkThreadOperationPermission(m, thread, actionFailureTitle(m, action), permissionMode)) {
      return false;
    }
    const key = scopedThreadKey(thread.environmentId, thread.id);
    // Drop only a repeat of the latest pending action; Settle → Un-settle → Settle must all send.
    if (latestPendingActions.current.get(key)?.action === action) {
      return false;
    }

    const pending = { action };
    latestPendingActions.current.set(key, pending);
    selectionHaptic();
    const succeeded = await (async () => {
      const wakeableSandbox =
        action === "unsettle" && canWakeSandboxEnvironment(thread.environmentId);
      if (
        (action === "settle" && !environmentConfigLoaded(thread.environmentId)) ||
        (action === "unsettle" &&
          !environmentConfigLoaded(thread.environmentId) &&
          !wakeableSandbox)
      ) {
        Dialog.alert(
          actionFailureTitle(m, action),
          m(
            msg(
              "This environment's server does not support settling yet. Update the server to use Settle.",
            ),
          ),
        );
        return false;
      }
      const deletedSandbox =
        isLocalArchiveOrDelete && isDeletedSandboxEnvironment(thread.environmentId);
      if (action === "archive" && !deletedSandbox && !threadCanArchive(thread.runtime)) {
        Dialog.alert(
          actionFailureTitle(m, action),
          m(msg("This thread is working. Interrupt it first, then try again.")),
        );
        return false;
      }
      const initialWake =
        action === "unsettle"
          ? await wakeSandboxEnvironmentForUnsettle(thread.environmentId)
          : null;
      if (initialWake?.status === "failed") {
        Dialog.alert(
          m(msg`Could not wake ${{ sandbox: sandboxDisplayName(initialWake.sandboxName) }}`),
          initialWake.message,
        );
        return false;
      }
      if (
        initialWake?.status === "not-wakeable" &&
        !environmentConfigLoaded(thread.environmentId)
      ) {
        Dialog.alert(
          actionFailureTitle(m, action),
          m(
            msg(
              "This environment's server does not support settling yet. Update the server to use Settle.",
            ),
          ),
        );
        return false;
      }
      if (action === "unsettle") ThreadUndo.invalidate("settle", key);
      onStarted?.();
      const localDeleteResult: {
        current: {
          readonly remainingThreadCount: number;
          readonly removedThreadIds: ReadonlyArray<EnvironmentThreadShell["id"]>;
        } | null;
      } = { current: null };
      const retryWakeFailure: {
        current: { readonly sandboxName: string; readonly message: string } | null;
      } = { current: null };
      const result = await withThreadDismissal(
        key,
        async () => {
          if (action === "unsettle") {
            const sendUnsettle = () =>
              // reason "user" pins the thread active: auto-settle stays
              // suppressed until real activity clears the pin server-side.
              unsettleMutation({
                environmentId: thread.environmentId,
                input: {
                  threadId: thread.id,
                  reason: "user",
                  ...(restoreUnsettledAt === undefined ? {} : { restoreUnsettledAt }),
                },
              });
            const unsettleResult = await sendUnsettle();
            if (
              initialWake?.status !== "woken" &&
              unsettleResult._tag === "Failure" &&
              isUnavailableUnsettleError(unsettleResult.cause)
            ) {
              const retryWake = await wakeSandboxEnvironmentForUnsettle(thread.environmentId, {
                force: true,
                refreshStatus: true,
              });
              if (retryWake.status === "failed") {
                retryWakeFailure.current = {
                  sandboxName: retryWake.sandboxName,
                  message: retryWake.message,
                };
                return unsettleResult;
              }
              if (retryWake.status === "woken") {
                return sendUnsettle();
              }
            }
            return unsettleResult;
          }
          if (deletedSandbox) {
            const localMutation =
              action === "archive"
                ? archiveLocalMutation
                : action === "unarchive"
                  ? unarchiveLocalMutation
                  : deleteLocalMutation;
            const localResult = await localMutation({
              environmentId: thread.environmentId,
              threadId: thread.id,
            });
            if (localResult._tag === "Success" && action === "delete") {
              localDeleteResult.current = localResult.value;
            }
            return localResult;
          }
          return (
            action === "settle"
              ? settleMutation
              : action === "archive"
                ? archiveMutation
                : action === "unarchive"
                  ? unarchiveMutation
                  : deleteMutation
          )({
            environmentId: thread.environmentId,
            input: { threadId: thread.id },
          });
        },
        (result) => result._tag === "Success",
      );
      if (result._tag === "Failure") {
        if (retryWakeFailure.current !== null) {
          Dialog.alert(
            m(
              msg`Could not wake ${{ sandbox: sandboxDisplayName(retryWakeFailure.current.sandboxName) }}`,
            ),
            retryWakeFailure.current.message,
          );
        } else {
          Dialog.alert(
            actionFailureTitle(m, action),
            actionFailureMessage(action, result.cause, m),
          );
        }
        return false;
      }
      onSucceeded?.(result.value);
      if (action === "archive" || action === "delete") {
        for (const kind of ["settle", "snooze", "pin"]) ThreadUndo.invalidate(kind, key);
      }
      if (isLocalArchiveOrDelete) {
        refreshArchivedThreadsForEnvironment(thread.environmentId);
      }
      if (action === "delete") {
        if (localDeleteResult.current) {
          for (const deletedId of new Set([
            thread.id,
            ...localDeleteResult.current.removedThreadIds,
          ])) {
            const deletedKey = scopedThreadKey(thread.environmentId, deletedId);
            for (const kind of ["settle", "snooze", "pin"]) ThreadUndo.invalidate(kind, deletedKey);
            evictEnvironmentThreadCache(thread.environmentId, deletedId);
            clearComposerDraft(deletedKey);
          }
          if (localDeleteResult.current.remainingThreadCount === 0) {
            void forgetDeletedSandboxEnvironment(thread.environmentId);
          }
        } else {
          clearComposerDraft(key);
        }
      }
      onCompleted?.(action, thread);
      return true;
    })();
    if (latestPendingActions.current.get(key) === pending) latestPendingActions.current.delete(key);
    return succeeded;
  };

  return executeAction;
}

// Hookless use* functions skip compilation, leaving their returned handlers unstable.
function confirmThreadDeletion(
  m: M,
  executeAction: (action: ThreadListAction, thread: EnvironmentThreadShell) => Promise<boolean>,
  thread: EnvironmentThreadShell,
) {
  if (
    !checkThreadOperationPermission(m, thread, actionFailureTitle(m, "delete"), "archiveOrDelete")
  ) {
    return;
  }
  const title = m(msg("Delete thread?"));
  const message = m(
    msg`“${{ title: thread.title }}” will be permanently deleted, including its terminal history.`,
  );
  Dialog.confirm({
    title,
    message,
    confirmText: m(msg({ context: "verb, confirms deleting a thread" })`Delete`),
    destructive: true,
    onConfirm: () => {
      void executeAction("delete", thread);
    },
  });
}

export function useThreadListActions(): {
  readonly archiveThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly confirmDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly settleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly snoozeThread: (thread: EnvironmentThreadShell, snoozedUntil: string) => Promise<boolean>;
  readonly unsnoozeThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly unsettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly pinThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly unpinThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly setThreadAutoSettle: (
    thread: EnvironmentThreadShell,
    enabled: boolean,
  ) => Promise<boolean>;
  readonly moveThread: (
    thread: EnvironmentThreadShell,
    direction: ThreadMoveDestination,
    options?: { readonly skipActiveReorder?: boolean },
  ) => Promise<boolean>;
  readonly renameThread: (thread: EnvironmentThreadShell) => void;
  readonly regenerateThreadTitle: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly settleThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly unsettleThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly snoozeThreads: (
    threads: ReadonlyArray<EnvironmentThreadShell>,
    snoozedUntil: string,
  ) => Promise<number>;
  readonly unsnoozeThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly pinThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly unpinThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly regenerateThreadTitles: (
    threads: ReadonlyArray<EnvironmentThreadShell>,
  ) => Promise<number>;
  readonly markThreadsUnread: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly archiveThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly confirmDeleteThreads: (
    threads: ReadonlyArray<EnvironmentThreadShell>,
    onDeleted?: (deletedKeys: ReadonlySet<string>) => void,
    onSettled?: (deletedKeys: ReadonlySet<string>) => void,
  ) => void;
} {
  const m = useMessages();
  const executeAction = useThreadActionExecutor();
  const archiveMutation = useAtomCommand(threadEnvironment.archive, { reportFailure: false });
  const deleteMutation = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const archiveLocalMutation = useAtomCommand(environmentShell.archiveLocalThread, {
    reportFailure: false,
  });
  const deleteLocalMutation = useAtomCommand(environmentShell.deleteLocalThread, {
    reportFailure: false,
  });
  const settleMutation = useAtomCommand(threadEnvironment.settle, { reportFailure: false });
  const unsettleMutation = useAtomCommand(threadEnvironment.unsettle, { reportFailure: false });
  const snoozeMutation = useAtomCommand(threadEnvironment.snooze, { reportFailure: false });
  const unsnoozeMutation = useAtomCommand(threadEnvironment.unsnooze, { reportFailure: false });
  const pinMutation = useAtomCommand(threadEnvironment.pin, { reportFailure: false });
  const unpinMutation = useAtomCommand(threadEnvironment.unpin, { reportFailure: false });
  const markUnreadMutation = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
  const setAutoSettleMutation = useAtomCommand(threadEnvironment.setAutoSettle, {
    reportFailure: false,
  });
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateTitle = useAtomCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const snoozeInFlightThreadKeys = useRef(new Set<string>());
  const titleRegenerationInFlightThreadKeys = useRef(new Set<string>());
  const bulkDeleteInFlight = useRef(false);

  const archiveThread = (thread: EnvironmentThreadShell) => executeAction("archive", thread);
  const runUndoPlan = async (
    thread: EnvironmentThreadShell,
    action: "Settled" | "Snoozed" | "Unpinned",
    plan: ThreadUndo.ThreadUndoPlan,
  ) => {
    let cancelledOnDevice = false;
    await ThreadUndo.executeThreadUndo(
      plan,
      async (step) => {
        if (
          cancelledOnDevice &&
          !ThreadUndo.restoresAfterDeviceCancel(
            step,
            appAtomRegistry
              .get(environmentThreadShells.threadShellsAtom)
              .find(
                (shell) => shell.environmentId === thread.environmentId && shell.id === thread.id,
              ),
          )
        ) {
          return true;
        }
        switch (step.action) {
          case "unsettle":
            return unsettleThread(thread, step.restoreUnsettledAt, (value) => {
              cancelledOnDevice = ThreadUndo.cancelledOnDevice(value);
            });
          case "unsnooze":
            return unsnoozeThread(thread);
          case "pin":
            return pinThread(thread, step.orderKey);
          case "reorderActive": {
            const result = await reorderActiveMutation({
              environmentId: thread.environmentId,
              input: { threadId: thread.id, orderKey: step.orderKey },
            });
            if (result._tag === "Failure") throw Cause.squash(result.cause);
            return true;
          }
          case "snooze": {
            if (Date.parse(step.snoozedUntil) <= Date.now()) {
              return action === "Snoozed" ? unsnoozeThread(thread) : true;
            }
            const failureTitle =
              action === "Snoozed"
                ? m(msg("Could not restore snooze"))
                : action === "Unpinned"
                  ? m(msg("Could not undo unpin"))
                  : m(msg("Could not undo settle"));
            if (!checkThreadOperationPermission(m, thread, failureTitle, true)) return false;
            const result = await snoozeMutation({
              environmentId: thread.environmentId,
              input: { threadId: thread.id, snoozedUntil: step.snoozedUntil },
            });
            if (result._tag === "Failure") {
              const error = Cause.squash(result.cause);
              if (ThreadUndo.isExpiredSnoozeRestoreFailure(error, step.snoozedUntil)) {
                return action === "Snoozed" ? unsnoozeThread(thread) : true;
              }
              Dialog.alert(
                m(msg("Could not restore snooze")),
                error instanceof Error
                  ? (errorDisplayMessage(error, m) ?? error.message)
                  : m(msg("The thread could not be snoozed.")),
              );
              return false;
            }
            return true;
          }
        }
      },
      (result) => result,
    );
  };
  const offerUndo = (
    thread: EnvironmentThreadShell,
    action: "Settled" | "Snoozed" | "Unpinned",
    claim: ReturnType<typeof ThreadUndo.begin>,
    plan: ThreadUndo.ThreadUndoPlan,
    sequence: number,
  ) =>
    showThreadUndoNotice({
      action,
      sequence,
      claim,
      undo: async () => {
        try {
          await runUndoPlan(thread, action, plan);
        } catch (error) {
          Dialog.alert(
            m(msg("Could not undo thread action")),
            error instanceof Error
              ? (errorDisplayMessage(error, m) ?? error.message)
              : m(msg("Try again.")),
          );
        }
      },
    });
  const offerBulkUndo = (
    entries: ReadonlyArray<{
      readonly thread: EnvironmentThreadShell;
      readonly claim: ReturnType<typeof ThreadUndo.begin>;
      readonly plan: ThreadUndo.ThreadUndoPlan;
    }>,
    action: "Settled" | "Snoozed" | "Unpinned",
    sequence: number,
  ) => {
    const currentEntries = entries.filter((entry) => entry.claim.isCurrent());
    if (currentEntries.length === 0) return;
    if (currentEntries.length === 1) {
      const only = currentEntries[0]!;
      offerUndo(only.thread, action, only.claim, only.plan, sequence);
      return;
    }
    let activeEntries = currentEntries;
    const claim = {
      isCurrent: () => currentEntries.some((entry) => entry.claim.isCurrent()),
      finish: () => {
        activeEntries = currentEntries.filter((entry) => entry.claim.isCurrent());
        for (const entry of currentEntries) entry.claim.finish();
      },
    };
    showThreadUndoNotice({
      action,
      count: currentEntries.length,
      sequence,
      claim,
      undo: async () => {
        try {
          await Promise.all(
            activeEntries.map((entry) => runUndoPlan(entry.thread, action, entry.plan)),
          );
        } catch (error) {
          Dialog.alert(
            m(msg("Could not undo thread action")),
            error instanceof Error
              ? (errorDisplayMessage(error, m) ?? error.message)
              : m(msg("Try again.")),
          );
        }
      },
    });
  };
  const settleThread = async (thread: EnvironmentThreadShell) => {
    const key = scopedThreadKey(thread.environmentId, thread.id);
    const plan = ThreadUndo.planThreadUndo("settle", thread);
    const sequence = ThreadUndo.nextSequence();
    let claim: ReturnType<typeof ThreadUndo.begin> | undefined;
    const succeeded = await executeAction("settle", thread, () => {
      ThreadUndo.invalidate("pin", key);
      ThreadUndo.invalidate("snooze", key);
      claim = ThreadUndo.begin("settle", key);
    });
    if (claim) {
      if (succeeded) offerUndo(thread, "Settled", claim, plan, sequence);
      else claim.finish();
    }
    return succeeded;
  };
  const snoozeThread = async (thread: EnvironmentThreadShell, snoozedUntil: string) => {
    if (!checkThreadOperationPermission(m, thread, m(msg("Could not snooze thread")), true)) {
      return false;
    }
    const key = scopedThreadKey(thread.environmentId, thread.id);
    if (snoozeInFlightThreadKeys.current.has(key)) {
      return false;
    }
    snoozeInFlightThreadKeys.current.add(key);
    return (async () => {
      if (!environmentConfigLoaded(thread.environmentId)) {
        Dialog.alert(
          m(msg("Could not snooze thread")),
          m(
            msg(
              "This environment's server does not support snoozing yet. Update the server to use Snooze.",
            ),
          ),
        );
        return false;
      }
      if (!canSnooze(thread, { now: new Date().toISOString() })) {
        Dialog.alert(
          m(msg("Could not snooze thread")),
          thread.hasPendingApprovals || thread.pendingSubagentRequest != null
            ? m(
                msg(
                  "This thread is waiting on you. Respond to the pending request before snoozing it.",
                ),
              )
            : m(msg("This thread is still starting a turn. Try again once it's running.")),
        );
        return false;
      }

      selectionHaptic();
      const sequence = ThreadUndo.nextSequence();
      const plan = ThreadUndo.planThreadUndo("snooze", thread);
      // Pinning clears snooze on the server, so older Unpinned/Settled undos must not re-pin over this snooze.
      ThreadUndo.invalidate("pin", key);
      ThreadUndo.invalidate("settle", key);
      const claim = ThreadUndo.begin("snooze", key);
      const result = await withThreadDismissal(
        key,
        () =>
          snoozeMutation({
            environmentId: thread.environmentId,
            input: {
              threadId: thread.id,
              snoozedUntil,
            },
          }),
        (result) => result._tag === "Success",
      );
      if (result._tag === "Failure") {
        claim.finish();
        const error = Cause.squash(result.cause);
        Dialog.alert(
          m(msg("Could not snooze thread")),
          error instanceof Error && errorDisplayMessage(error, m) !== null
            ? (errorDisplayMessage(error, m) ?? error.message)
            : m(msg("The thread could not be snoozed.")),
        );
        return false;
      }
      offerUndo(thread, "Snoozed", claim, plan, sequence);
      return true;
    })().finally(() => {
      snoozeInFlightThreadKeys.current.delete(key);
    });
  };
  const unsnoozeThread = async (thread: EnvironmentThreadShell) => {
    if (!checkThreadOperationPermission(m, thread, m(msg("Could not wake thread")), true)) {
      return false;
    }
    const key = scopedThreadKey(thread.environmentId, thread.id);
    if (snoozeInFlightThreadKeys.current.has(key)) {
      return false;
    }
    snoozeInFlightThreadKeys.current.add(key);
    return (async () => {
      if (!environmentConfigLoaded(thread.environmentId)) {
        Dialog.alert(
          m(msg("Could not wake thread")),
          m(
            msg(
              "This environment's server does not support snoozing yet. Update the server to wake this thread.",
            ),
          ),
        );
        return false;
      }

      selectionHaptic();
      ThreadUndo.invalidate("snooze", key);
      const result = await withThreadDismissal(
        key,
        () =>
          unsnoozeMutation({
            environmentId: thread.environmentId,
            input: { threadId: thread.id, reason: "user" },
          }),
        (result) => result._tag === "Success",
      );
      if (result._tag === "Failure") {
        const error = Cause.squash(result.cause);
        Dialog.alert(
          m(msg("Could not wake thread")),
          error instanceof Error && errorDisplayMessage(error, m) !== null
            ? (errorDisplayMessage(error, m) ?? error.message)
            : m(msg("The thread could not be woken.")),
        );
        return false;
      }
      return true;
    })().finally(() => {
      snoozeInFlightThreadKeys.current.delete(key);
    });
  };
  const unsettleThread = async (
    thread: EnvironmentThreadShell,
    restoreUnsettledAt?: string | null,
    onSucceeded?: (value: unknown) => void,
  ) =>
    (await executeAction("unsettle", thread, undefined, restoreUnsettledAt, onSucceeded)) === true;
  const pinThread = async (thread: EnvironmentThreadShell, restoreOrderKey?: string | null) => {
    if (!checkThreadOperationPermission(m, thread, m(msg("Could not pin thread")))) return false;
    if (!environmentConfigLoaded(thread.environmentId)) {
      Dialog.alert(
        m(msg("Could not pin thread")),
        m(
          msg(
            "This environment's server does not support pinning yet. Update the server to use Pin.",
          ),
        ),
      );
      return false;
    }
    selectionHaptic();
    const shells = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
    let firstKey: string | null = null;
    for (const shell of shells) {
      if (shell.pinnedAt == null || shell.pinOrderKey == null) continue;
      if (firstKey === null || shell.pinOrderKey < firstKey) firstKey = shell.pinOrderKey;
    }
    const orderKey =
      restoreOrderKey === undefined
        ? (pinOrderKeyBetween(null, firstKey) ?? undefined)
        : (restoreOrderKey ?? undefined);
    ThreadUndo.invalidate("pin", scopedThreadKey(thread.environmentId, thread.id));
    // Pinning clears snooze, so older Settled or Snoozed undos would fight this pin.
    ThreadUndo.invalidate("settle", scopedThreadKey(thread.environmentId, thread.id));
    ThreadUndo.invalidate("snooze", scopedThreadKey(thread.environmentId, thread.id));
    const result = await withThreadDismissal(
      scopedThreadKey(thread.environmentId, thread.id),
      () =>
        pinMutation({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, ...(orderKey !== undefined ? { orderKey } : {}) },
        }),
      (result) => result._tag === "Success",
    );
    if (result._tag === "Failure") {
      const error = Cause.squash(result.cause);
      Dialog.alert(
        m(msg("Could not pin thread")),
        error instanceof Error && errorDisplayMessage(error, m) !== null
          ? (errorDisplayMessage(error, m) ?? error.message)
          : m(msg("The thread could not be pinned.")),
      );
      return false;
    }
    return true;
  };
  const unpinThread = async (thread: EnvironmentThreadShell) => {
    if (!checkThreadOperationPermission(m, thread, m(msg("Could not unpin thread")))) return false;
    if (!environmentConfigLoaded(thread.environmentId)) {
      Dialog.alert(
        m(msg("Could not unpin thread")),
        m(
          msg(
            "This environment's server does not support pinning yet. Update the server to use Pin.",
          ),
        ),
      );
      return false;
    }
    selectionHaptic();
    const sequence = ThreadUndo.nextSequence();
    const plan = ThreadUndo.planThreadUndo("unpin", thread);
    const claim = ThreadUndo.begin("pin", scopedThreadKey(thread.environmentId, thread.id));
    const result = await withThreadDismissal(
      scopedThreadKey(thread.environmentId, thread.id),
      () =>
        unpinMutation({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        }),
      (result) => result._tag === "Success",
    );
    if (result._tag === "Failure") {
      claim.finish();
      const error = Cause.squash(result.cause);
      Dialog.alert(
        m(msg("Could not unpin thread")),
        error instanceof Error && errorDisplayMessage(error, m) !== null
          ? (errorDisplayMessage(error, m) ?? error.message)
          : m(msg("The thread could not be unpinned.")),
      );
      return false;
    }
    offerUndo(thread, "Unpinned", claim, plan, sequence);
    return true;
  };
  const setThreadAutoSettle = async (thread: EnvironmentThreadShell, enabled: boolean) => {
    if (!environmentSupportsAutoSettleOptOut(thread.environmentId)) {
      Dialog.alert(
        m(msg("Could not update auto-settle")),
        m(
          msg(
            "This environment's server does not support turning auto-settle off per thread yet. Update the server to use it.",
          ),
        ),
      );
      return false;
    }
    selectionHaptic();
    const result = await setAutoSettleMutation({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, enabled },
    });
    if (result._tag === "Failure") {
      const error = Cause.squash(result.cause);
      Dialog.alert(
        m(msg("Could not update auto-settle")),
        error instanceof Error && errorDisplayMessage(error, m) !== null
          ? (errorDisplayMessage(error, m) ?? error.message)
          : m(msg("The auto-settle setting could not be changed.")),
      );
      return false;
    }
    return true;
  };
  const regenerateThreadTitle = async (thread: EnvironmentThreadShell) => {
    if (!checkThreadOperationPermission(m, thread, m(msg("Could not regenerate title"))))
      return false;
    const key = scopedThreadKey(thread.environmentId, thread.id);
    if (thread.titleRegeneration != null || titleRegenerationInFlightThreadKeys.current.has(key)) {
      return false;
    }
    if (!environmentConfigLoaded(thread.environmentId)) {
      Dialog.alert(
        m(msg("Could not regenerate title")),
        m(
          msg(
            "This environment's server does not support title regeneration yet. Update the server to regenerate thread titles.",
          ),
        ),
      );
      return false;
    }

    titleRegenerationInFlightThreadKeys.current.add(key);
    selectionHaptic();
    return (async () => {
      const result = await regenerateTitle({
        environmentId: thread.environmentId,
        input: { threadId: thread.id },
      });
      if (result._tag === "Failure") {
        const error = Cause.squash(result.cause);
        Dialog.alert(
          m(msg("Could not regenerate title")),
          error instanceof Error && errorDisplayMessage(error, m) !== null
            ? (errorDisplayMessage(error, m) ?? error.message)
            : m(msg("The thread title could not be regenerated.")),
        );
        return false;
      }
      if (result.value?.status === "failed") {
        Dialog.alert(
          m(msg("Could not regenerate title")),
          result.value.message ?? m(msg("The thread title could not be regenerated.")),
        );
        return false;
      }
      return true;
    })().finally(() => {
      titleRegenerationInFlightThreadKeys.current.delete(key);
    });
  };
  const renameThread = (thread: EnvironmentThreadShell) => {
    const commit = (title: string) => {
      const resolution = resolveThreadTitleRename({ title, originalTitle: thread.title });
      if (resolution.action === "reject-empty") {
        Dialog.alert(m(msg("Could not rename thread")), m(msg("Thread title cannot be empty.")));
        return;
      }
      if (resolution.action === "noop") return;
      selectionHaptic();
      void updateThreadMetadata({
        environmentId: thread.environmentId,
        input: { threadId: thread.id, title: resolution.title },
      }).then((result) => {
        if (result._tag === "Success") return;
        const error = Cause.squash(result.cause);
        Dialog.alert(
          m(msg("Could not rename thread")),
          error instanceof Error && errorDisplayMessage(error, m) !== null
            ? (errorDisplayMessage(error, m) ?? error.message)
            : m(msg("The thread could not be renamed.")),
        );
      });
    };

    Dialog.prompt({
      title: m(msg("Rename thread")),
      initialValue: thread.title,
      confirmText: m(msg({ context: "verb, confirms renaming a thread" })`Rename`),
      onConfirm: commit,
    });
  };

  // Plan against the complete section so filtering does not change a move.
  const reorderPinnedMutation = useAtomCommand(threadEnvironment.reorderPin, {
    reportFailure: false,
  });
  const reorderActiveMutation = useAtomCommand(threadEnvironment.reorderActive, {
    reportFailure: false,
  });
  const moveThread = async (
    thread: EnvironmentThreadShell,
    direction: ThreadMoveDestination,
    options?: { readonly skipActiveReorder?: boolean },
  ) => {
    const isWakeableUnsettleMove =
      typeof direction === "object" &&
      direction.section === "active" &&
      options?.skipActiveReorder === true &&
      thread.settledOverride === "settled" &&
      thread.pinnedAt == null &&
      canWakeSandboxEnvironment(thread.environmentId);
    if (
      !checkThreadOperationPermission(
        m,
        thread,
        m(msg("Could not move thread")),
        isWakeableUnsettleMove ? "triage" : "operate",
      )
    )
      return false;
    if (getPendingThreadOrder() !== null || appAtomRegistry.get(threadDropBusyAtom)) return false;
    // Held rows could carry a pin or an order key that the server has replaced, so a move
    // first shows the latest rows. A replay still holds rows until it is live; then it waits.
    if (appAtomRegistry.get(steadyShellsHoldingAtom)) showLatestThreadRows();
    if (appAtomRegistry.get(steadyShellsHoldingAtom)) return false;
    const shells = appAtomRegistry.get(steadyNavigationThreadShellsAtom);
    const current = shells.find(
      (row) => row.id === thread.id && row.environmentId === thread.environmentId,
    );
    if (!current || current.archivedAt !== null) return false;
    thread = current;
    const section =
      typeof direction === "object" && direction.section !== undefined
        ? direction.section
        : thread.pinnedAt != null
          ? "pinned"
          : "active";
    if (section === "settled") {
      if (!environmentConfigLoaded(thread.environmentId)) return false;
      appAtomRegistry.set(threadDropBusyAtom, true);
      const settled = await settleThread(thread);
      appAtomRegistry.set(threadDropBusyAtom, false);
      return settled;
    }
    if (section === "active" && options?.skipActiveReorder === true) {
      const lifecycle = threadDropLifecycle(thread, "active", new Date().toISOString());
      if (!lifecycle.unpin && !lifecycle.unsettle && !lifecycle.unsnooze) return false;
      const wakeableOnlyUnsettle =
        !lifecycle.unpin &&
        !lifecycle.unsnooze &&
        lifecycle.unsettle &&
        canWakeSandboxEnvironment(thread.environmentId);
      if (!environmentConfigLoaded(thread.environmentId) && !wakeableOnlyUnsettle) return false;
      if (!wakeableOnlyUnsettle && !hasThreadOperationPermission(thread, "operate")) return false;
      appAtomRegistry.set(threadDropBusyAtom, true);
      const moved =
        (!lifecycle.unpin || (await unpinThread(thread))) &&
        (!lifecycle.unsettle || (await unsettleThread(thread))) &&
        (!lifecycle.unsnooze || (await unsnoozeThread(thread)));
      appAtomRegistry.set(threadDropBusyAtom, false);
      return moved;
    }
    const configs = appAtomRegistry.get(environmentServerConfigsAtom);
    const connectedEnvironmentIds = new Set(appAtomRegistry.get(connectedEnvironmentIdsAtom));

    if (!connectedEnvironmentIds.has(thread.environmentId)) return false;

    if (!configs.has(thread.environmentId)) {
      Dialog.alert(
        m(msg("Could not move thread")),
        m(
          msg(
            "This environment's server does not support reordering these threads. Update the server to arrange them.",
          ),
        ),
      );
      return false;
    }
    const ordered = getThreadListOrderedSection({
      threads: shells,
      section,
      now: new Date().toISOString(),
      queuedThreadKeys: appAtomRegistry.get(queuedThreadKeysAtom),
      settlementEnvironmentIds: new Set(configs.keys()),
      snoozeEnvironmentIds: new Set(configs.keys()),
    });
    const assignments = createThreadMovePlanner({
      allThreads: shells,
      ordered,
      section,
      reorderableEnvironmentIds: new Set(
        [...configs.keys()].filter((environmentId) => connectedEnvironmentIds.has(environmentId)),
      ),
    })(scopedThreadKey(thread.environmentId, thread.id), direction);
    if (assignments === null) return false;
    const lifecycle = threadDropLifecycle(thread, section, new Date().toISOString());
    const crossSection = !ordered.some(
      (row) => row.id === thread.id && row.environmentId === thread.environmentId,
    );
    const shellByKey = new Map(
      shells.map((shell) => [scopedThreadKey(shell.environmentId, shell.id), shell]),
    );
    for (const assignment of assignments) {
      const target = shellByKey.get(assignment.id);
      if (target && !checkThreadOperationPermission(m, target, m(msg("Could not move thread"))))
        return false;
    }
    selectionHaptic();
    appAtomRegistry.set(threadDropBusyAtom, true);
    const pending = crossSection
      ? null
      : beginPendingThreadOrder(
          createPendingThreadOrder({
            section,
            ordered,
            movedId: scopedThreadKey(thread.environmentId, thread.id),
            direction,
            assignments,
          }),
        );
    const reorder = section === "pinned" ? reorderPinnedMutation : reorderActiveMutation;
    const moved = await (async () => {
      if (crossSection) {
        if (section === "pinned") {
          const orderKey = assignments.find(
            ({ id }) => id === scopedThreadKey(thread.environmentId, thread.id),
          )?.orderKey;
          // Same as pinThread: older Unpinned, Settled, or Snoozed undos would fight this pin.
          ThreadUndo.invalidate("pin", scopedThreadKey(thread.environmentId, thread.id));
          ThreadUndo.invalidate("settle", scopedThreadKey(thread.environmentId, thread.id));
          ThreadUndo.invalidate("snooze", scopedThreadKey(thread.environmentId, thread.id));
          const result = await pinMutation({
            environmentId: thread.environmentId,
            input: { threadId: thread.id, ...(orderKey === undefined ? {} : { orderKey }) },
          });
          if (result._tag === "Failure") {
            Dialog.alert(m(msg("Could not pin thread")), String(Cause.squash(result.cause)));
            return false;
          }
        } else {
          if (lifecycle.unpin && !(await unpinThread(thread))) return false;
          if (lifecycle.unsettle && !(await unsettleThread(thread))) return false;
          if (lifecycle.unsnooze && !(await unsnoozeThread(thread))) return false;
        }
      }
      for (const assignment of assignments) {
        if (
          crossSection &&
          section === "pinned" &&
          thread.pinnedAt == null &&
          assignment.id === scopedThreadKey(thread.environmentId, thread.id)
        )
          continue;
        if (pending !== null && !pending.isPending()) return false;
        const target = shellByKey.get(assignment.id);
        if (target === undefined) continue;
        if (!checkThreadOperationPermission(m, target, m(msg("Could not move thread"))))
          return false;
        ThreadUndo.invalidate("pin", scopedThreadKey(target.environmentId, target.id));
        const result = await reorder({
          environmentId: target.environmentId,
          input: { threadId: target.id, orderKey: assignment.orderKey },
        });
        if (result._tag === "Failure") {
          const error = Cause.squash(result.cause);
          Dialog.alert(
            m(msg("Could not move thread")),
            error instanceof Error && errorDisplayMessage(error, m) !== null
              ? (errorDisplayMessage(error, m) ?? error.message)
              : m(msg("The thread could not be moved.")),
          );
          return false;
        }
      }
      pending?.complete();
      return true;
    })();
    if (!moved) pending?.cancel();
    appAtomRegistry.set(threadDropBusyAtom, false);
    return moved;
  };

  const confirmDeleteThread = (thread: EnvironmentThreadShell) =>
    confirmThreadDeletion(m, executeAction, thread);

  const settleThreads = async (inputThreads: ReadonlyArray<EnvironmentThreadShell>) => {
    const threads = deduplicateLiveThreads(inputThreads);
    if (threads.length === 0) return 0;
    const failures: string[] = [];
    const eligible: EnvironmentThreadShell[] = [];
    for (const thread of threads) {
      if (thread.settledOverride === "settled") continue;
      if (!hasThreadOperationPermission(thread, true)) {
        failures.push(m(msg("This connection cannot change threads.")));
        continue;
      }
      if (!environmentConfigLoaded(thread.environmentId)) {
        failures.push(
          m(
            msg(
              "This environment's server does not support settling yet. Update the server to use Settle.",
            ),
          ),
        );
        continue;
      }
      eligible.push(thread);
    }
    if (eligible.length > 0) selectionHaptic();
    const sequence = ThreadUndo.nextSequence();
    const succeeded: {
      readonly thread: EnvironmentThreadShell;
      readonly claim: ReturnType<typeof ThreadUndo.begin>;
      readonly plan: ThreadUndo.ThreadUndoPlan;
    }[] = [];
    await Promise.all(
      eligible.map(async (thread) => {
        const key = scopedThreadKey(thread.environmentId, thread.id);
        const plan = ThreadUndo.planThreadUndo("settle", thread);
        ThreadUndo.invalidate("pin", key);
        ThreadUndo.invalidate("snooze", key);
        const claim = ThreadUndo.begin("settle", key);
        const result = await settleMutation({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        });
        if (result._tag === "Failure") {
          claim.finish();
          failures.push(causeErrorText(result.cause, m(ACTION_FAILURES.settle), m));
          return;
        }
        succeeded.push({ thread, claim, plan });
      }),
    );
    if (succeeded.length > 0) offerBulkUndo(succeeded, "Settled", sequence);
    if (failures.length > 0) {
      const count = failures.length;
      Dialog.alert(
        count === 1
          ? actionFailureTitle(m, "settle")
          : m(
              msg`${plural(
                { count },
                {
                  one: part`Could not settle ${{ count }} thread`,
                  other: part`Could not settle ${{ count }} threads`,
                },
              )}`,
            ),
        failures[0]!,
      );
    }
    return succeeded.length;
  };

  const unsettleThreads = async (inputThreads: ReadonlyArray<EnvironmentThreadShell>) => {
    const threads = deduplicateLiveThreads(inputThreads);
    if (threads.length === 0) return 0;
    const failures: string[] = [];
    const eligible: EnvironmentThreadShell[] = [];
    for (const thread of threads) {
      if (!hasThreadOperationPermission(thread, true)) {
        failures.push(m(msg("This connection cannot change threads.")));
        continue;
      }
      if (
        !environmentConfigLoaded(thread.environmentId) &&
        !canWakeSandboxEnvironment(thread.environmentId)
      ) {
        failures.push(
          m(
            msg(
              "This environment's server does not support settling yet. Update the server to use Settle.",
            ),
          ),
        );
        continue;
      }
      eligible.push(thread);
    }
    if (eligible.length > 0) selectionHaptic();
    let succeededCount = 0;
    await Promise.all(
      eligible.map(async (thread) => {
        const key = scopedThreadKey(thread.environmentId, thread.id);
        const wake = await wakeSandboxEnvironmentForUnsettle(thread.environmentId);
        if (wake.status === "failed") {
          failures.push(wake.message);
          return;
        }
        if (wake.status === "not-wakeable" && !environmentConfigLoaded(thread.environmentId)) {
          failures.push(
            m(
              msg(
                "This environment's server does not support settling yet. Update the server to use Settle.",
              ),
            ),
          );
          return;
        }
        ThreadUndo.invalidate("settle", key);
        const sendUnsettle = () =>
          unsettleMutation({
            environmentId: thread.environmentId,
            input: { threadId: thread.id, reason: "user" },
          });
        let result = await sendUnsettle();
        if (
          wake.status !== "woken" &&
          result._tag === "Failure" &&
          isUnavailableUnsettleError(result.cause)
        ) {
          const retryWake = await wakeSandboxEnvironmentForUnsettle(thread.environmentId, {
            force: true,
            refreshStatus: true,
          });
          if (retryWake.status === "failed") {
            failures.push(retryWake.message);
            return;
          }
          if (retryWake.status === "woken") {
            result = await sendUnsettle();
          }
        }
        if (result._tag === "Failure") {
          failures.push(causeErrorText(result.cause, m(ACTION_FAILURES.unsettle), m));
          return;
        }
        succeededCount += 1;
      }),
    );
    if (failures.length > 0) {
      const count = failures.length;
      Dialog.alert(
        count === 1
          ? actionFailureTitle(m, "unsettle")
          : m(
              msg`${plural(
                { count },
                {
                  one: part`Could not un-settle ${{ count }} thread`,
                  other: part`Could not un-settle ${{ count }} threads`,
                },
              )}`,
            ),
        failures[0]!,
      );
    }
    return succeededCount;
  };

  const snoozeThreads = async (
    inputThreads: ReadonlyArray<EnvironmentThreadShell>,
    snoozedUntil: string,
  ) => {
    const threads = deduplicateLiveThreads(inputThreads);
    if (threads.length === 0) return 0;
    const nowIso = new Date().toISOString();
    const failures: string[] = [];
    const eligible: EnvironmentThreadShell[] = [];
    for (const thread of threads) {
      const key = scopedThreadKey(thread.environmentId, thread.id);
      if (snoozeInFlightThreadKeys.current.has(key)) continue;
      if (!hasThreadOperationPermission(thread, true)) {
        failures.push(m(msg("This connection cannot change threads.")));
        continue;
      }
      if (!environmentConfigLoaded(thread.environmentId)) {
        failures.push(
          m(
            msg(
              "This environment's server does not support snoozing yet. Update the server to use Snooze.",
            ),
          ),
        );
        continue;
      }
      if (!canSnooze(thread, { now: nowIso })) {
        failures.push(
          thread.hasPendingApprovals || thread.pendingSubagentRequest != null
            ? m(
                msg(
                  "This thread is waiting on you. Respond to the pending request before snoozing it.",
                ),
              )
            : m(msg("This thread is still starting a turn. Try again once it's running.")),
        );
        continue;
      }
      snoozeInFlightThreadKeys.current.add(key);
      eligible.push(thread);
    }
    if (eligible.length > 0) selectionHaptic();
    const sequence = ThreadUndo.nextSequence();
    const succeeded: {
      readonly thread: EnvironmentThreadShell;
      readonly claim: ReturnType<typeof ThreadUndo.begin>;
      readonly plan: ThreadUndo.ThreadUndoPlan;
    }[] = [];
    await Promise.all(
      eligible.map((thread) => {
        const key = scopedThreadKey(thread.environmentId, thread.id);
        const plan = ThreadUndo.planThreadUndo("snooze", thread);
        ThreadUndo.invalidate("pin", key);
        ThreadUndo.invalidate("settle", key);
        const claim = ThreadUndo.begin("snooze", key);
        return (async () => {
          const result = await snoozeMutation({
            environmentId: thread.environmentId,
            input: { threadId: thread.id, snoozedUntil },
          });
          if (result._tag === "Failure") {
            claim.finish();
            failures.push(
              causeErrorText(result.cause, m(msg("The thread could not be snoozed.")), m),
            );
            return;
          }
          succeeded.push({ thread, claim, plan });
        })().finally(() => {
          snoozeInFlightThreadKeys.current.delete(key);
        });
      }),
    );
    if (succeeded.length > 0) offerBulkUndo(succeeded, "Snoozed", sequence);
    if (failures.length > 0) {
      const count = failures.length;
      Dialog.alert(
        count === 1
          ? m(msg("Could not snooze thread"))
          : m(
              msg`${plural(
                { count },
                {
                  one: part`Could not snooze ${{ count }} thread`,
                  other: part`Could not snooze ${{ count }} threads`,
                },
              )}`,
            ),
        failures[0]!,
      );
    }
    return succeeded.length;
  };

  const unsnoozeThreads = async (inputThreads: ReadonlyArray<EnvironmentThreadShell>) => {
    const threads = deduplicateLiveThreads(inputThreads);
    if (threads.length === 0) return 0;
    const failures: string[] = [];
    const eligible: EnvironmentThreadShell[] = [];
    for (const thread of threads) {
      const key = scopedThreadKey(thread.environmentId, thread.id);
      if (snoozeInFlightThreadKeys.current.has(key)) continue;
      if (!hasThreadOperationPermission(thread, true)) {
        failures.push(m(msg("This connection cannot change threads.")));
        continue;
      }
      if (!environmentConfigLoaded(thread.environmentId)) {
        failures.push(
          m(
            msg(
              "This environment's server does not support snoozing yet. Update the server to wake this thread.",
            ),
          ),
        );
        continue;
      }
      snoozeInFlightThreadKeys.current.add(key);
      eligible.push(thread);
    }
    if (eligible.length > 0) selectionHaptic();
    let succeededCount = 0;
    await Promise.all(
      eligible.map((thread) => {
        const key = scopedThreadKey(thread.environmentId, thread.id);
        ThreadUndo.invalidate("snooze", key);
        return (async () => {
          const result = await unsnoozeMutation({
            environmentId: thread.environmentId,
            input: { threadId: thread.id, reason: "user" },
          });
          if (result._tag === "Failure") {
            failures.push(
              causeErrorText(result.cause, m(msg("The thread could not be woken.")), m),
            );
            return;
          }
          succeededCount += 1;
        })().finally(() => {
          snoozeInFlightThreadKeys.current.delete(key);
        });
      }),
    );
    if (failures.length > 0) {
      const count = failures.length;
      Dialog.alert(
        count === 1
          ? m(msg("Could not wake thread"))
          : m(
              msg`${plural(
                { count },
                {
                  one: part`Could not wake ${{ count }} thread`,
                  other: part`Could not wake ${{ count }} threads`,
                },
              )}`,
            ),
        failures[0]!,
      );
    }
    return succeededCount;
  };

  const pinThreads = async (inputThreads: ReadonlyArray<EnvironmentThreadShell>) => {
    const threads = deduplicateLiveThreads(inputThreads);
    if (threads.length === 0) return 0;
    const failures: string[] = [];
    const eligible: EnvironmentThreadShell[] = [];
    for (const thread of threads) {
      if (!hasThreadOperationPermission(thread)) {
        failures.push(m(msg("This connection cannot change threads.")));
        continue;
      }
      if (!environmentConfigLoaded(thread.environmentId)) {
        failures.push(
          m(
            msg(
              "This environment's server does not support pinning yet. Update the server to use Pin.",
            ),
          ),
        );
        continue;
      }
      eligible.push(thread);
    }
    if (eligible.length > 0) selectionHaptic();
    const shells = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
    let firstKey: string | null = null;
    for (const shell of shells) {
      if (shell.pinnedAt == null || shell.pinOrderKey == null) continue;
      if (firstKey === null || shell.pinOrderKey < firstKey) firstKey = shell.pinOrderKey;
    }
    // Assign descending order keys from last to first so selected order is preserved at the top.
    const orderKeys = new Map<string, string | undefined>();
    let cursor = firstKey;
    for (let index = eligible.length - 1; index >= 0; index -= 1) {
      const thread = eligible[index]!;
      const nextKey = pinOrderKeyBetween(null, cursor);
      if (nextKey !== null) cursor = nextKey;
      orderKeys.set(scopedThreadKey(thread.environmentId, thread.id), nextKey ?? undefined);
    }
    let succeededCount = 0;
    await Promise.all(
      eligible.map(async (thread) => {
        const key = scopedThreadKey(thread.environmentId, thread.id);
        const orderKey = orderKeys.get(key);
        ThreadUndo.invalidate("pin", key);
        ThreadUndo.invalidate("settle", key);
        ThreadUndo.invalidate("snooze", key);
        const result = await pinMutation({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, ...(orderKey !== undefined ? { orderKey } : {}) },
        });
        if (result._tag === "Failure") {
          failures.push(causeErrorText(result.cause, m(msg("The thread could not be pinned.")), m));
          return;
        }
        succeededCount += 1;
      }),
    );
    if (failures.length > 0) {
      const count = failures.length;
      Dialog.alert(
        count === 1
          ? m(msg("Could not pin thread"))
          : m(
              msg`${plural(
                { count },
                {
                  one: part`Could not pin ${{ count }} thread`,
                  other: part`Could not pin ${{ count }} threads`,
                },
              )}`,
            ),
        failures[0]!,
      );
    }
    return succeededCount;
  };

  const unpinThreads = async (inputThreads: ReadonlyArray<EnvironmentThreadShell>) => {
    const threads = deduplicateLiveThreads(inputThreads);
    if (threads.length === 0) return 0;
    const failures: string[] = [];
    const eligible: EnvironmentThreadShell[] = [];
    for (const thread of threads) {
      if (thread.pinnedAt == null) continue;
      if (!hasThreadOperationPermission(thread)) {
        failures.push(m(msg("This connection cannot change threads.")));
        continue;
      }
      if (!environmentConfigLoaded(thread.environmentId)) {
        failures.push(
          m(
            msg(
              "This environment's server does not support pinning yet. Update the server to use Pin.",
            ),
          ),
        );
        continue;
      }
      eligible.push(thread);
    }
    if (eligible.length > 0) selectionHaptic();
    const sequence = ThreadUndo.nextSequence();
    const succeeded: {
      readonly thread: EnvironmentThreadShell;
      readonly claim: ReturnType<typeof ThreadUndo.begin>;
      readonly plan: ThreadUndo.ThreadUndoPlan;
    }[] = [];
    await Promise.all(
      eligible.map(async (thread) => {
        const key = scopedThreadKey(thread.environmentId, thread.id);
        const plan = ThreadUndo.planThreadUndo("unpin", thread);
        const claim = ThreadUndo.begin("pin", key);
        const result = await unpinMutation({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        });
        if (result._tag === "Failure") {
          claim.finish();
          failures.push(
            causeErrorText(result.cause, m(msg("The thread could not be unpinned.")), m),
          );
          return;
        }
        succeeded.push({ thread, claim, plan });
      }),
    );
    if (succeeded.length > 0) offerBulkUndo(succeeded, "Unpinned", sequence);
    if (failures.length > 0) {
      const count = failures.length;
      Dialog.alert(
        count === 1
          ? m(msg("Could not unpin thread"))
          : m(
              msg`${plural(
                { count },
                {
                  one: part`Could not unpin ${{ count }} thread`,
                  other: part`Could not unpin ${{ count }} threads`,
                },
              )}`,
            ),
        failures[0]!,
      );
    }
    return succeeded.length;
  };

  const regenerateThreadTitles = async (inputThreads: ReadonlyArray<EnvironmentThreadShell>) => {
    const threads = deduplicateLiveThreads(inputThreads);
    if (threads.length === 0) return 0;
    const failures: string[] = [];
    const eligible: EnvironmentThreadShell[] = [];
    for (const thread of threads) {
      const key = scopedThreadKey(thread.environmentId, thread.id);
      if (
        thread.titleRegeneration != null ||
        titleRegenerationInFlightThreadKeys.current.has(key)
      ) {
        continue;
      }
      if (!hasThreadOperationPermission(thread)) {
        failures.push(m(msg("This connection cannot change threads.")));
        continue;
      }
      if (!environmentConfigLoaded(thread.environmentId)) {
        failures.push(
          m(
            msg(
              "This environment's server does not support title regeneration yet. Update the server to regenerate thread titles.",
            ),
          ),
        );
        continue;
      }
      titleRegenerationInFlightThreadKeys.current.add(key);
      eligible.push(thread);
    }
    if (eligible.length > 0) selectionHaptic();
    let succeededCount = 0;
    await Promise.all(
      eligible.map((thread) => {
        const key = scopedThreadKey(thread.environmentId, thread.id);
        return (async () => {
          const result = await regenerateTitle({
            environmentId: thread.environmentId,
            input: { threadId: thread.id },
          });
          if (result._tag === "Failure") {
            failures.push(
              causeErrorText(result.cause, m(msg("The thread title could not be regenerated.")), m),
            );
            return;
          }
          if (result.value?.status === "failed") {
            failures.push(
              result.value.message ?? m(msg("The thread title could not be regenerated.")),
            );
            return;
          }
          succeededCount += 1;
        })().finally(() => {
          titleRegenerationInFlightThreadKeys.current.delete(key);
        });
      }),
    );
    if (failures.length > 0) {
      const count = failures.length;
      Dialog.alert(
        count === 1
          ? m(msg("Could not regenerate title"))
          : m(
              msg`${plural(
                { count },
                {
                  one: part`Could not regenerate ${{ count }} title`,
                  other: part`Could not regenerate ${{ count }} titles`,
                },
              )}`,
            ),
        failures[0]!,
      );
    }
    return succeededCount;
  };

  const markThreadsUnread = async (inputThreads: ReadonlyArray<EnvironmentThreadShell>) => {
    const threads = deduplicateLiveThreads(inputThreads);
    if (threads.length === 0) return 0;
    const failures: string[] = [];
    const eligible: EnvironmentThreadShell[] = [];
    for (const thread of threads) {
      if (!hasThreadOperationPermission(thread)) {
        failures.push(m(msg("This connection cannot change threads.")));
        continue;
      }
      if (thread.latestRun?.completedAt == null) continue;
      if (!threadCanArchive(thread.runtime)) {
        failures.push(m(msg("This thread is working. Interrupt it first, then try again.")));
        continue;
      }
      eligible.push(thread);
    }
    if (eligible.length > 0) selectionHaptic();
    let succeededCount = 0;
    await Promise.all(
      eligible.map(async (thread) => {
        const result = await markUnreadMutation({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        });
        if (result._tag === "Failure") {
          failures.push(
            causeErrorText(result.cause, m(msg("The thread could not be marked unread.")), m),
          );
          return;
        }
        succeededCount += 1;
      }),
    );
    if (failures.length > 0) {
      const count = failures.length;
      Dialog.alert(
        count === 1
          ? m(msg("Could not mark thread unread"))
          : m(
              msg`${plural(
                { count },
                {
                  one: part`Could not mark ${{ count }} thread unread`,
                  other: part`Could not mark ${{ count }} threads unread`,
                },
              )}`,
            ),
        failures[0]!,
      );
    }
    return succeededCount;
  };

  const archiveThreads = async (inputThreads: ReadonlyArray<EnvironmentThreadShell>) => {
    const threads = deduplicateLiveThreads(inputThreads);
    if (threads.length === 0) return 0;
    const failures: string[] = [];
    const eligible: EnvironmentThreadShell[] = [];
    for (const thread of threads) {
      if (!hasThreadOperationPermission(thread, "archiveOrDelete")) {
        failures.push(m(msg("This connection cannot change threads.")));
        continue;
      }
      const deletedSandbox = isDeletedSandboxEnvironment(thread.environmentId);
      if (!deletedSandbox && !threadCanArchive(thread.runtime)) {
        failures.push(m(msg("This thread is working. Interrupt it first, then try again.")));
        continue;
      }
      eligible.push(thread);
    }
    if (eligible.length > 0) selectionHaptic();
    let succeededCount = 0;
    const refreshedEnvironments = new Set<EnvironmentThreadShell["environmentId"]>();
    await Promise.all(
      eligible.map(async (thread) => {
        const key = scopedThreadKey(thread.environmentId, thread.id);
        const result = isDeletedSandboxEnvironment(thread.environmentId)
          ? await archiveLocalMutation({
              environmentId: thread.environmentId,
              threadId: thread.id,
            })
          : await archiveMutation({
              environmentId: thread.environmentId,
              input: { threadId: thread.id },
            });
        if (result._tag === "Failure") {
          failures.push(causeErrorText(result.cause, m(ACTION_FAILURES.archive), m));
          return;
        }
        for (const kind of ["settle", "snooze", "pin"]) ThreadUndo.invalidate(kind, key);
        refreshedEnvironments.add(thread.environmentId);
        succeededCount += 1;
      }),
    );
    for (const environmentId of refreshedEnvironments) {
      refreshArchivedThreadsForEnvironment(environmentId);
    }
    if (failures.length > 0) {
      const count = failures.length;
      Dialog.alert(
        count === 1
          ? actionFailureTitle(m, "archive")
          : m(
              msg`${plural(
                { count },
                {
                  one: part`Could not archive ${{ count }} thread`,
                  other: part`Could not archive ${{ count }} threads`,
                },
              )}`,
            ),
        failures[0]!,
      );
    }
    return succeededCount;
  };

  const confirmDeleteThreads = (
    inputThreads: ReadonlyArray<EnvironmentThreadShell>,
    onDeleted?: (deletedKeys: ReadonlySet<string>) => void,
    onSettled?: (deletedKeys: ReadonlySet<string>) => void,
  ) => {
    if (bulkDeleteInFlight.current) {
      onSettled?.(new Set());
      return;
    }
    const targets = deduplicateLiveThreads(inputThreads);
    if (targets.length === 0) {
      onSettled?.(new Set());
      return;
    }
    if (!targets.every((thread) => hasThreadOperationPermission(thread, "archiveOrDelete"))) {
      Dialog.alert(
        actionFailureTitle(m, "delete"),
        m(msg("This connection cannot change threads.")),
      );
      onSettled?.(new Set());
      return;
    }
    bulkDeleteInFlight.current = true;
    let confirmRunning = false;
    const count = targets.length;
    const only = count === 1 ? targets[0]! : null;
    Dialog.confirm({
      title:
        only !== null
          ? m(msg("Delete thread?"))
          : m(
              msg`${plural(
                { count },
                {
                  one: part`Delete ${{ count }} thread?`,
                  other: part`Delete ${{ count }} threads?`,
                },
              )}`,
            ),
      message:
        only !== null
          ? m(
              msg`“${{ title: only.title }}” will be permanently deleted, including its terminal history.`,
            )
          : m(
              msg`${plural(
                { count },
                {
                  one: part`This ${{ count }} thread will be permanently deleted, including its terminal history.`,
                  other: part`These ${{ count }} threads will be permanently deleted, including their terminal history.`,
                },
              )}`,
            ),
      confirmText: m(msg({ context: "verb, confirms deleting a thread" })`Delete`),
      destructive: true,
      onCancel: () => {
        bulkDeleteInFlight.current = false;
        onSettled?.(new Set());
      },
      onConfirm: () => {
        if (confirmRunning) return;
        confirmRunning = true;
        bulkDeleteInFlight.current = true;
        const deletedKeys = new Set<string>();
        void (async () => {
          const liveTargets = deduplicateLiveThreads(targets);
          const failures: string[] = [];
          const permitted: EnvironmentThreadShell[] = [];
          for (const thread of liveTargets) {
            if (!hasThreadOperationPermission(thread, "archiveOrDelete")) {
              failures.push(m(msg("This connection cannot change threads.")));
              continue;
            }
            permitted.push(thread);
          }
          if (permitted.length > 0) selectionHaptic();
          const refreshedEnvironments = new Set<EnvironmentThreadShell["environmentId"]>();
          const emptyDeletedEnvironments = new Set<EnvironmentThreadShell["environmentId"]>();
          if (permitted.length > 0) {
            await Promise.all(
              permitted.map(async (thread) => {
                const key = scopedThreadKey(thread.environmentId, thread.id);
                if (isDeletedSandboxEnvironment(thread.environmentId)) {
                  const localResult = await deleteLocalMutation({
                    environmentId: thread.environmentId,
                    threadId: thread.id,
                  });
                  if (localResult._tag === "Failure") {
                    failures.push(causeErrorText(localResult.cause, m(ACTION_FAILURES.delete), m));
                    return;
                  }
                  for (const deletedId of new Set([
                    thread.id,
                    ...localResult.value.removedThreadIds,
                  ])) {
                    const deletedKey = scopedThreadKey(thread.environmentId, deletedId);
                    for (const kind of ["settle", "snooze", "pin"]) {
                      ThreadUndo.invalidate(kind, deletedKey);
                    }
                    evictEnvironmentThreadCache(thread.environmentId, deletedId);
                    clearComposerDraft(deletedKey);
                    deletedKeys.add(deletedKey);
                  }
                  if (localResult.value.remainingThreadCount === 0) {
                    emptyDeletedEnvironments.add(thread.environmentId);
                  }
                  refreshedEnvironments.add(thread.environmentId);
                  return;
                }
                const result = await deleteMutation({
                  environmentId: thread.environmentId,
                  input: { threadId: thread.id },
                });
                if (result._tag === "Failure") {
                  failures.push(causeErrorText(result.cause, m(ACTION_FAILURES.delete), m));
                  return;
                }
                for (const kind of ["settle", "snooze", "pin"]) ThreadUndo.invalidate(kind, key);
                clearComposerDraft(key);
                refreshedEnvironments.add(thread.environmentId);
                deletedKeys.add(key);
              }),
            );
          }
          for (const environmentId of emptyDeletedEnvironments) {
            void forgetDeletedSandboxEnvironment(environmentId);
          }
          for (const environmentId of refreshedEnvironments) {
            refreshArchivedThreadsForEnvironment(environmentId);
          }
          if (failures.length > 0) {
            const failureCount = failures.length;
            Dialog.alert(
              failureCount === 1
                ? actionFailureTitle(m, "delete")
                : m(
                    msg`${plural(
                      { count: failureCount },
                      {
                        one: part`Could not delete ${{ count: failureCount }} thread`,
                        other: part`Could not delete ${{ count: failureCount }} threads`,
                      },
                    )}`,
                  ),
              failures[0]!,
            );
          }
          if (deletedKeys.size > 0) onDeleted?.(deletedKeys);
        })().finally(() => {
          confirmRunning = false;
          bulkDeleteInFlight.current = false;
          onSettled?.(deletedKeys);
        });
      },
    });
  };

  // Stable, so a list that re-renders does not re-render every row these reach.
  // `moveThread` looks up its own row, and refuses while a list holds older rows.
  return {
    archiveThread: useStableCallback((thread: EnvironmentThreadShell) =>
      archiveThread(liveThread(thread)),
    ),
    confirmDeleteThread: useStableCallback((thread: EnvironmentThreadShell) =>
      confirmDeleteThread(liveThread(thread)),
    ),
    settleThread: useStableCallback((thread: EnvironmentThreadShell) =>
      settleThread(liveThread(thread)),
    ),
    snoozeThread: useStableCallback((thread: EnvironmentThreadShell, snoozedUntil: string) =>
      snoozeThread(liveThread(thread), snoozedUntil),
    ),
    unsnoozeThread: useStableCallback((thread: EnvironmentThreadShell) =>
      unsnoozeThread(liveThread(thread)),
    ),
    unsettleThread: useStableCallback((thread: EnvironmentThreadShell) =>
      unsettleThread(liveThread(thread)),
    ),
    pinThread: useStableCallback((thread: EnvironmentThreadShell) => pinThread(liveThread(thread))),
    unpinThread: useStableCallback((thread: EnvironmentThreadShell) =>
      unpinThread(liveThread(thread)),
    ),
    setThreadAutoSettle: useStableCallback((thread: EnvironmentThreadShell, enabled: boolean) =>
      setThreadAutoSettle(liveThread(thread), enabled),
    ),
    moveThread: useStableCallback(moveThread),
    renameThread: useStableCallback((thread: EnvironmentThreadShell) =>
      renameThread(liveThread(thread)),
    ),
    regenerateThreadTitle: useStableCallback((thread: EnvironmentThreadShell) =>
      regenerateThreadTitle(liveThread(thread)),
    ),
    settleThreads: useStableCallback(settleThreads),
    unsettleThreads: useStableCallback(unsettleThreads),
    snoozeThreads: useStableCallback(snoozeThreads),
    unsnoozeThreads: useStableCallback(unsnoozeThreads),
    pinThreads: useStableCallback(pinThreads),
    unpinThreads: useStableCallback(unpinThreads),
    regenerateThreadTitles: useStableCallback(regenerateThreadTitles),
    markThreadsUnread: useStableCallback(markThreadsUnread),
    archiveThreads: useStableCallback(archiveThreads),
    confirmDeleteThreads: useStableCallback(confirmDeleteThreads),
  };
}

export function useArchivedThreadListActions(
  onCompleted: (thread: EnvironmentThreadShell) => void,
): {
  readonly unarchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly confirmDeleteThread: (thread: EnvironmentThreadShell) => void;
} {
  const m = useMessages();
  const handleCompleted = (_action: ThreadListAction, thread: EnvironmentThreadShell) => {
    onCompleted(thread);
  };
  const executeAction = useThreadActionExecutor(handleCompleted);
  const unarchiveThread = (thread: EnvironmentThreadShell) => {
    void executeAction("unarchive", thread);
  };
  const confirmDeleteThread = (thread: EnvironmentThreadShell) =>
    confirmThreadDeletion(m, executeAction, thread);

  return { unarchiveThread, confirmDeleteThread };
}
