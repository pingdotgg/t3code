import { readThreadFolderMembers } from "@t3tools/client-runtime/state/thread-folders";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { orchestrationEnvironment } from "../../state/orchestration";
import { ThreadFolderId, type ThreadFolderMutation, type ThreadId } from "@t3tools/contracts";
import {
  type EnvironmentThreadFolder,
  resolveFolderReorder,
  scopedThreadFolderKey,
  type ThreadFolderCollectChoice,
  threadFolderCollectUpdate,
  withSubfolderThreads,
} from "@t3tools/client-runtime/state/thread-folders";
import { uuidv4 } from "../../lib/uuid";
import { serverEnvironment, threadFoldersAtom } from "../../state/server";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { ThreadMoveDestination } from "../threads/threadOrder";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { showThreadUndoNotice } from "./thread-undo-notice";
import { canSnooze, effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Haptics from "expo-haptics";
import { msg } from "gt-react-native";
import { useRef } from "react";

import { withThreadDismissal } from "./thread-dismissal";
import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { refreshArchivedThreadsForEnvironment } from "../archive/useArchivedThreadSnapshots";
import { pinOrderKeyBetween } from "@t3tools/client-runtime/state/thread-sort";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { readEnvironmentScope, readEnvironmentScopeDenied } from "../../state/session";
import { clearComposerDraft } from "../../state/use-composer-drafts";
import {
  environmentThreadShells,
  steadyNavigationThreadShellsAtom,
  steadyShellsHoldingAtom,
  threadEnvironment,
} from "../../state/threads";
import { queuedThreadKeysAtom } from "../../state/use-thread-outbox";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  beginPendingThreadOrder,
  getPendingThreadOrder,
  addingRelatedThreadsAtom,
  threadDropBusyAtom,
} from "../../state/thread-order";
import {
  createPendingThreadOrder,
  createThreadMovePlanner,
  threadDropLifecycle,
} from "../threads/threadOrder";
import { getThreadListV2OrderedSection } from "../threads/threadListV2";
import { threadCanArchive } from "./threadArchive";
import { resolveThreadTitleRename } from "../threads/thread-title-rename";
import { useStableCallback } from "../../lib/useStableCallback";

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

function actionFailureMessage(action: ThreadListAction, cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return m(ACTION_FAILURES[action]);
}

function selectionHaptic(): void {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
}

function actionFailureTitle(action: ThreadListAction): string {
  if (action === "archive") return m(msg("Could not archive thread"));
  if (action === "unarchive") return m(msg("Could not unarchive thread"));
  if (action === "settle") return m(msg("Could not settle thread"));
  if (action === "unsettle") return m(msg("Could not un-settle thread"));
  return m(msg("Could not delete thread"));
}

/**
 * Settle, snooze and their undo queue while the environment is offline, so `triage` allows them
 * until the host has answered without the scope.
 */
function checkThreadOperationPermission(
  thread: Pick<EnvironmentThreadShell, "environmentId">,
  title: string,
  triage = false,
): boolean {
  if (
    triage
      ? !readEnvironmentScopeDenied(thread.environmentId, AuthOrchestrationOperateScope)
      : readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)
  ) {
    return true;
  }
  Dialog.alert(title, m(msg("This connection cannot change threads.")));
  return false;
}

/**
 * The live row of a thread that a list passes to an action. A list holds its rows while an
 * environment synchronizes (`steadyNavigationThreadShellsAtom`), so its row can be older than
 * the client's data: an undo plan or a guard read from it would use replaced state.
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
  const archiveMutation = useAtomCommand(threadEnvironment.archive, { reportFailure: false });
  const unarchiveMutation = useAtomCommand(threadEnvironment.unarchive, { reportFailure: false });
  const deleteMutation = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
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
    const triage = action === "settle" || action === "unsettle";
    if (!checkThreadOperationPermission(thread, actionFailureTitle(action), triage)) return false;
    const key = scopedThreadKey(thread.environmentId, thread.id);
    // Drop only a repeat of the latest pending action; Settle → Un-settle → Settle must all send.
    if (latestPendingActions.current.get(key)?.action === action) {
      return false;
    }

    const pending = { action };
    latestPendingActions.current.set(key, pending);
    selectionHaptic();
    const succeeded = await (async () => {
      if (
        (action === "settle" || action === "unsettle") &&
        !environmentConfigLoaded(thread.environmentId)
      ) {
        Dialog.alert(
          actionFailureTitle(action),
          m(
            msg(
              "This environment's server does not support settling yet. Update the server to use Settle.",
            ),
          ),
        );
        return false;
      }
      if (action === "archive" && !threadCanArchive(thread.runtime)) {
        Dialog.alert(
          actionFailureTitle(action),
          m(msg("This thread is working. Interrupt it first, then try again.")),
        );
        return false;
      }
      if (action === "unsettle") ThreadUndo.invalidate("settle", key);
      onStarted?.();
      const result = await withThreadDismissal(
        key,
        async () =>
          action === "unsettle"
            ? // reason "user" pins the thread active: auto-settle stays
              // suppressed until real activity clears the pin server-side.
              await unsettleMutation({
                environmentId: thread.environmentId,
                input: {
                  threadId: thread.id,
                  reason: "user",
                  ...(restoreUnsettledAt === undefined ? {} : { restoreUnsettledAt }),
                },
              })
            : await (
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
              }),
        (result) => result._tag === "Success",
      );
      if (result._tag === "Failure") {
        Dialog.alert(actionFailureTitle(action), actionFailureMessage(action, result.cause));
        return false;
      }
      onSucceeded?.(result.value);
      if (action === "archive" || action === "delete") {
        for (const kind of ["settle", "snooze", "pin"]) ThreadUndo.invalidate(kind, key);
      }
      if (action === "archive" || action === "unarchive" || action === "delete") {
        refreshArchivedThreadsForEnvironment(thread.environmentId);
      }
      if (action === "delete") clearComposerDraft(key);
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
  executeAction: (action: ThreadListAction, thread: EnvironmentThreadShell) => Promise<boolean>,
  thread: EnvironmentThreadShell,
) {
  if (!checkThreadOperationPermission(thread, actionFailureTitle("delete"))) return;
  const title = m(msg("Delete thread?"));
  const message = m(
    msg("“{title}” will be permanently deleted, including its terminal history.", {
      title: thread.title,
    }),
  );
  Dialog.confirm({
    title,
    message,
    confirmText: m(msg("Delete", { $context: "verb, confirms deleting a thread" })),
    destructive: true,
    onConfirm: () => {
      void executeAction("delete", thread);
    },
  });
}

export type ThreadFolderParkAction =
  | "pin"
  | "unpin"
  | "settle"
  | "unsettle"
  | "wake"
  | { readonly snoozedUntil: string };

export function useThreadListActions(): {
  readonly moveThreadToFolder: (
    thread: EnvironmentThreadShell,
    folderId: ThreadFolderId | null,
  ) => Promise<boolean>;
  readonly createFolder: (thread: EnvironmentThreadShell) => void;
  readonly createSubfolder: (parent: EnvironmentThreadFolder) => void;
  readonly nestFolder: (
    folder: EnvironmentThreadFolder,
    parentFolderId: ThreadFolderId | null,
  ) => Promise<boolean>;
  readonly renameFolder: (folder: EnvironmentThreadFolder) => void;
  readonly deleteFolder: (folder: EnvironmentThreadFolder, withThreads: boolean) => Promise<void>;
  readonly moveFolder: (
    folder: EnvironmentThreadFolder,
    direction: "up" | "down",
    shown: ReadonlyArray<EnvironmentThreadFolder>,
  ) => Promise<boolean>;
  readonly setFolderCollect: (
    folder: EnvironmentThreadFolder,
    choice: ThreadFolderCollectChoice,
  ) => Promise<boolean>;
  readonly applyFolderRule: (folder: EnvironmentThreadFolder) => Promise<boolean>;
  readonly parkFolder: (
    folder: EnvironmentThreadFolder,
    action: ThreadFolderParkAction,
  ) => Promise<boolean>;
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
  ) => Promise<boolean>;
  readonly renameThread: (thread: EnvironmentThreadShell) => void;
  readonly regenerateThreadTitle: (thread: EnvironmentThreadShell) => Promise<boolean>;
} {
  const folderMutation = useAtomCommand(serverEnvironment.mutateThreadFolders, {
    reportFailure: false,
  });
  const mutateFolder = async (
    target: Pick<EnvironmentThreadShell, "environmentId">,
    mutation: ThreadFolderMutation,
  ) => {
    if (!checkThreadOperationPermission(target, m(msg("Could not change folder")))) return false;
    if (
      appAtomRegistry.get(environmentServerConfigsAtom).get(target.environmentId)?.environment
        .capabilities.threadFolders !== true
    )
      return false;
    selectionHaptic();
    const result = await folderMutation({ environmentId: target.environmentId, input: mutation });
    if (result._tag === "Success") return true;
    const error = Cause.squash(result.cause);
    Dialog.alert(
      m(msg("Could not change folder")),
      error instanceof Error ? error.message : m(msg("Try again.")),
    );
    return false;
  };
  // `shown` is the folder's own section (open or settled), in screen order.
  const moveFolder = (
    folder: EnvironmentThreadFolder,
    direction: "up" | "down",
    shown: ReadonlyArray<EnvironmentThreadFolder>,
  ) => {
    const order = appAtomRegistry
      .get(threadFoldersAtom)
      .filter((candidate) => candidate.environmentId === folder.environmentId)
      .map((candidate) => candidate.id);
    const ids = shown.map((candidate) => candidate.id);
    const index = ids.indexOf(folder.id);
    const move = resolveFolderReorder(
      order,
      ids,
      folder.id,
      direction === "up" ? index - 1 : index + 2,
    );
    if (index < 0 || index === (direction === "up" ? 0 : ids.length - 1) || move === null) {
      return Promise.resolve(false);
    }
    return mutateFolder(folder, { type: "folder.reorder", folderId: folder.id, ...move });
  };
  const setFolderCollect = (folder: EnvironmentThreadFolder, choice: ThreadFolderCollectChoice) => {
    const update = threadFolderCollectUpdate(folder, choice);
    return update ? mutateFolder(folder, update) : Promise.resolve(false);
  };
  const applyFolderRule = (folder: EnvironmentThreadFolder) => {
    const key = scopedThreadFolderKey(folder);
    const adding = appAtomRegistry.get(addingRelatedThreadsAtom);
    if (adding.includes(key)) return Promise.resolve(false);
    appAtomRegistry.set(addingRelatedThreadsAtom, [...adding, key]);
    return mutateFolder(folder, { type: "folder.applyRule", folderId: folder.id }).finally(() =>
      appAtomRegistry.set(
        addingRelatedThreadsAtom,
        appAtomRegistry.get(addingRelatedThreadsAtom).filter((entry) => entry !== key),
      ),
    );
  };
  const loadFolderMembers = async (folder: EnvironmentThreadFolder) => {
    try {
      const members = await readThreadFolderMembers(
        folder,
        appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
        async (threadId) => {
          const result = await executeAtomQuery(
            appAtomRegistry,
            orchestrationEnvironment.threadFamily({
              environmentId: folder.environmentId,
              input: { threadId },
            }),
            { refresh: true, reportFailure: false },
          );
          if (result._tag !== "Success") throw new Error("Could not load folder threads.");
          return result.value.threads.map((thread) =>
            presentThreadShell(folder.environmentId, thread),
          );
        },
      );
      return members.filter((thread) => thread.archivedAt === null && thread.deletedAt === null);
    } catch {
      Dialog.alert(
        m(msg("Could not change folder")),
        m(msg("Could not load every thread. Try again.")),
      );
      return null;
    }
  };
  // Members that need the user cannot snooze, so a snoozed folder skips them. A parent's
  // actions cover its subfolders too.
  const parkFolder = async (folder: EnvironmentThreadFolder, action: ThreadFolderParkAction) => {
    if (action === "pin" || action === "unpin") {
      return mutateFolder(folder, {
        type: "folder.update",
        folderId: folder.id,
        pinned: action === "pin",
      });
    }
    const allMembers = await loadFolderMembers(
      withSubfolderThreads(appAtomRegistry.get(threadFoldersAtom), folder),
    );
    if (allMembers === null) return false;
    const now = new Date().toISOString();
    const results = await Promise.all(
      allMembers.flatMap((thread) => {
        const settled = thread.settledOverride === "settled";
        if (action === "settle") return settled ? [] : [settleThread(thread)];
        if (action === "unsettle") return settled ? [unsettleThread(thread)] : [];
        if (action === "wake") return thread.snoozedUntil != null ? [unsnoozeThread(thread)] : [];
        return settled || effectiveSnoozed(thread, { now }) || !canSnooze(thread, { now })
          ? []
          : [snoozeThread(thread, action.snoozedUntil)];
      }),
    );
    return results.every(Boolean);
  };
  const moveThreadToFolder = (thread: EnvironmentThreadShell, folderId: ThreadFolderId | null) =>
    mutateFolder(thread, { type: "folder.move", threadIds: [thread.id], folderId });
  const nestFolder = (folder: EnvironmentThreadFolder, parentFolderId: ThreadFolderId | null) =>
    mutateFolder(folder, { type: "folder.nest", folderId: folder.id, parentFolderId });
  // A folder for a thread, or an empty subfolder inside a top-level folder.
  const promptNewFolder = (
    target: Pick<EnvironmentThreadShell, "environmentId">,
    title: string,
    contents: { readonly threadIds: [ThreadId] } | { readonly parentFolderId: ThreadFolderId },
  ) => {
    if (!checkThreadOperationPermission(target, m(msg("Could not create folder")))) return;
    Dialog.prompt({
      title,
      initialValue: "",
      confirmText: m(msg("Create", { $context: "verb, confirms creating a folder" })),
      onConfirm: (value) => {
        const name = value.trim();
        if (!name || name.length > 80) {
          Dialog.alert(
            m(msg("Could not create folder")),
            m(msg("Use a name with 1 to 80 characters.")),
          );
          return;
        }
        void mutateFolder(target, {
          type: "folder.create",
          folderId: ThreadFolderId.make(`folder:${uuidv4()}`),
          name,
          ...contents,
        });
      },
    });
  };
  const createFolder = (thread: EnvironmentThreadShell) =>
    promptNewFolder(thread, m(msg("New folder")), { threadIds: [thread.id] });
  const createSubfolder = (parent: EnvironmentThreadFolder) =>
    promptNewFolder(parent, m(msg("New subfolder")), { parentFolderId: parent.id });
  const renameFolder = (folder: EnvironmentThreadFolder) => {
    if (!checkThreadOperationPermission(folder, m(msg("Could not rename folder")))) return;
    Dialog.prompt({
      title: m(msg("Rename folder")),
      initialValue: folder.name,
      confirmText: m(msg("Rename", { $context: "verb, confirms renaming a folder" })),
      onConfirm: (value) => {
        const name = value.trim();
        if (!name || name.length > 80) {
          Dialog.alert(
            m(msg("Could not rename folder")),
            m(msg("Use a name with 1 to 80 characters.")),
          );
          return;
        }
        if (name === folder.name) return;
        void mutateFolder(folder, { type: "folder.update", folderId: folder.id, name });
      },
    });
  };
  const deleteFolder = async (folder: EnvironmentThreadFolder, withThreads: boolean) => {
    if (!checkThreadOperationPermission(folder, m(msg("Could not delete folder")))) return;
    const threads = withThreads ? await loadFolderMembers(folder) : [];
    if (threads === null) return;
    const subfolders = appAtomRegistry
      .get(threadFoldersAtom)
      .filter(
        (candidate) =>
          candidate.environmentId === folder.environmentId &&
          candidate.parentFolderId === folder.id,
      );
    // Its subfolders move to the top level and keep their threads.
    const subfoldersMoveUp =
      subfolders.length === 0
        ? []
        : [
            m(
              msg(
                "{count, plural, one {{count} subfolder ({names}) moves to the top level; its threads stay in it.} other {{count} subfolders ({names}) move to the top level; their threads stay in them.}}",
                {
                  count: subfolders.length,
                  names: subfolders.map((child) => child.name).join(", "),
                },
              ),
            ),
          ];
    Dialog.confirm({
      title: withThreads
        ? m(
            msg(
              "{count, plural, one {Delete folder and {count} thread?} other {Delete folder and {count} threads?}}",
              { count: threads.length },
            ),
          )
        : m(msg("Delete folder?")),
      message: [
        withThreads
          ? m(msg("The threads will be permanently deleted, including their terminal history."))
          : m(msg("Threads will stay in your thread list.")),
        ...subfoldersMoveUp,
      ].join("\n"),
      confirmText: m(msg("Delete", { $context: "verb, confirms deleting a folder" })),
      destructive: true,
      onConfirm: () => {
        void (async () => {
          for (const thread of threads) {
            if (!(await executeAction("delete", thread))) return;
          }
          await mutateFolder(folder, { type: "folder.delete", folderId: folder.id });
        })();
      },
    });
  };
  const executeAction = useThreadActionExecutor();
  const snoozeMutation = useAtomCommand(threadEnvironment.snooze, { reportFailure: false });
  const unsnoozeMutation = useAtomCommand(threadEnvironment.unsnooze, { reportFailure: false });
  const pinMutation = useAtomCommand(threadEnvironment.pin, { reportFailure: false });
  const unpinMutation = useAtomCommand(threadEnvironment.unpin, { reportFailure: false });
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

  const archiveThread = (thread: EnvironmentThreadShell) => executeAction("archive", thread);
  const offerUndo = (
    thread: EnvironmentThreadShell,
    action: "Settled" | "Snoozed" | "Unpinned",
    claim: ReturnType<typeof ThreadUndo.begin>,
    plan: ThreadUndo.ThreadUndoPlan,
  ) =>
    showThreadUndoNotice({
      action,
      claim,
      undo: async () => {
        try {
          let cancelledOnDevice = false;
          await ThreadUndo.executeThreadUndo(
            plan,
            async (step) => {
              if (cancelledOnDevice) return true;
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
                  const failureTitle =
                    action === "Unpinned"
                      ? m(msg("Could not undo unpin"))
                      : m(msg("Could not undo settle"));
                  if (!checkThreadOperationPermission(thread, failureTitle, true)) return false;
                  const result = await snoozeMutation({
                    environmentId: thread.environmentId,
                    input: { threadId: thread.id, snoozedUntil: step.snoozedUntil },
                  });
                  if (result._tag === "Failure") {
                    const error = Cause.squash(result.cause);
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
  const settleThread = async (thread: EnvironmentThreadShell) => {
    const key = scopedThreadKey(thread.environmentId, thread.id);
    const plan = ThreadUndo.planThreadUndo("settle", thread);
    let claim: ReturnType<typeof ThreadUndo.begin> | undefined;
    const succeeded = await executeAction("settle", thread, () => {
      ThreadUndo.invalidate("pin", key);
      ThreadUndo.invalidate("snooze", key);
      claim = ThreadUndo.begin("settle", key);
    });
    if (claim) {
      if (succeeded) offerUndo(thread, "Settled", claim, plan);
      else claim.finish();
    }
    return succeeded;
  };
  const snoozeThread = async (thread: EnvironmentThreadShell, snoozedUntil: string) => {
    if (!checkThreadOperationPermission(thread, m(msg("Could not snooze thread")), true)) {
      return false;
    }
    const key = scopedThreadKey(thread.environmentId, thread.id);
    if (snoozeInFlightThreadKeys.current.has(key)) {
      return false;
    }
    snoozeInFlightThreadKeys.current.add(key);
    const succeeded = await (async () => {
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
      offerUndo(thread, "Snoozed", claim, ThreadUndo.planThreadUndo("snooze"));
      return true;
    })();
    snoozeInFlightThreadKeys.current.delete(key);
    return succeeded;
  };
  const unsnoozeThread = async (thread: EnvironmentThreadShell) => {
    if (!checkThreadOperationPermission(thread, m(msg("Could not wake thread")), true)) {
      return false;
    }
    const key = scopedThreadKey(thread.environmentId, thread.id);
    if (snoozeInFlightThreadKeys.current.has(key)) {
      return false;
    }
    snoozeInFlightThreadKeys.current.add(key);
    const succeeded = await (async () => {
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
    })();
    snoozeInFlightThreadKeys.current.delete(key);
    return succeeded;
  };
  const unsettleThread = async (
    thread: EnvironmentThreadShell,
    restoreUnsettledAt?: string | null,
    onSucceeded?: (value: unknown) => void,
  ) =>
    (await executeAction("unsettle", thread, undefined, restoreUnsettledAt, onSucceeded)) === true;
  const pinThread = async (thread: EnvironmentThreadShell, restoreOrderKey?: string) => {
    if (!checkThreadOperationPermission(thread, m(msg("Could not pin thread")))) return false;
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
    const orderKey = restoreOrderKey ?? pinOrderKeyBetween(null, firstKey) ?? undefined;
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
    if (!checkThreadOperationPermission(thread, m(msg("Could not unpin thread")))) return false;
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
    offerUndo(thread, "Unpinned", claim, plan);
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
    if (!checkThreadOperationPermission(thread, m(msg("Could not regenerate title")))) return false;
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
    const succeeded = await (async () => {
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
    })();
    titleRegenerationInFlightThreadKeys.current.delete(key);
    return succeeded;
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
      confirmText: m(msg("Rename", { $context: "verb, confirms renaming a thread" })),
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
  const moveThread = async (thread: EnvironmentThreadShell, direction: ThreadMoveDestination) => {
    if (!checkThreadOperationPermission(thread, m(msg("Could not move thread")))) return false;
    if (getPendingThreadOrder() !== null || appAtomRegistry.get(threadDropBusyAtom)) return false;
    // The rows on screen can be older than the server's while they wait to show. A move
    // planned from them could act on a pin or an order key that the server has replaced.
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
    const ordered = getThreadListV2OrderedSection({
      threads: shells,
      folders: appAtomRegistry.get(threadFoldersAtom),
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
      if (target && !checkThreadOperationPermission(target, m(msg("Could not move thread"))))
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
        if (!checkThreadOperationPermission(target, m(msg("Could not move thread")))) return false;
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
    confirmThreadDeletion(executeAction, thread);

  // Stable, so a list that re-renders does not re-render every row these reach.
  // `moveThread` looks up its own row, and refuses while a list holds older rows.
  return {
    moveThreadToFolder,
    createFolder,
    createSubfolder,
    nestFolder,
    renameFolder,
    deleteFolder,
    moveFolder,
    setFolderCollect,
    applyFolderRule,
    parkFolder,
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
  };
}

export function useArchivedThreadListActions(
  onCompleted: (thread: EnvironmentThreadShell) => void,
): {
  readonly unarchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly confirmDeleteThread: (thread: EnvironmentThreadShell) => void;
} {
  const handleCompleted = (_action: ThreadListAction, thread: EnvironmentThreadShell) => {
    onCompleted(thread);
  };
  const executeAction = useThreadActionExecutor(handleCompleted);
  const unarchiveThread = (thread: EnvironmentThreadShell) => {
    void executeAction("unarchive", thread);
  };
  const confirmDeleteThread = (thread: EnvironmentThreadShell) =>
    confirmThreadDeletion(executeAction, thread);

  return { unarchiveThread, confirmDeleteThread };
}
