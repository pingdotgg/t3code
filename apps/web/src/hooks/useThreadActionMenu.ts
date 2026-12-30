import { isPersistentBotChat } from "@t3tools/contracts/orchestrationV2";
import {
  joinableGroups,
  openThreadGroupDialog,
  ungrouped,
  useSetThreadGroups,
} from "../components/ThreadGroupDialog";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { requestCustomSnooze } from "../components/customSnoozeDialogStore";
import { canShareWithGuestAtom } from "../components/chat/guestShareAvailability";
import { openGuestShareDialog } from "../components/chat/guestShareDialogState";
import { canShareOnTeamRelayAtom } from "../components/teamRelay/teamRelayAvailability";
import { openTeamRelayShareDialog } from "../components/teamRelay/teamRelayShareDialogState";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { canSnooze, effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { useRouter } from "@tanstack/react-router";
import { type M, useMessages, msg } from "gt-react";

import { pickSnoozePreset, resolveSnoozePresets } from "../components/Sidebar.snooze";
import {
  buildThreadActionMenuItems,
  canMarkLatestRunUnread,
  isThreadTriageAction,
  threadActionRequiresOperate,
  type ThreadActionMenuId,
  type ThreadActionMenuState,
} from "../components/threadActionMenu.logic";
import { titleRegenerationToast } from "../components/threadTitleRegenerationToast";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { copyThreadReference } from "../lib/copyThreadReference";
import { popOutThread } from "../threadPopoutActions";
import {
  closeThreadPopout,
  focusedThreadPopout,
  isThreadPoppedOut,
  threadPopoutsSupported,
} from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import { canMoveThreadWorkspace, openThreadWorkspaceDialog } from "../state/threadWorkspace";
import { openThreadHandoffDialog, readCanMoveThreads } from "../state/threadHandoff";
import { threadEnvironment } from "../state/threads";
import { threadTriagePermitted, useOrchestrationCommand } from "../state/use-orchestration-command";
import { readEnvironmentScope } from "../state/session";
import {
  readEnvironmentServerConfigLoaded,
  readEnvironmentSupportsAutoSettleOptOut,
  readProjects,
  readThreadShell,
} from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { isSplitPaneThread } from "../splitViewStore";
import {
  buildSplitContextMenuItems,
  isSplitContextAction,
  runSplitContextMenuAction,
} from "../components/split/openInSplit";
import { settleAndAdvance, snoozeAndAdvance } from "../settleAndAdvance";
import { configuredHostedAppUrl } from "../hostedPairing";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { buildPhysicalToLogicalProjectKeyMap } from "../sidebarProjectGrouping";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useCopyToClipboard } from "./useCopyToClipboard";
import { type NewThreadHandler, useNewThreadHandler } from "./useHandleNewThread";
import { useClientSettings } from "./useSettings";
import { canTurnThreadIntoProject, useThreadActions } from "./useThreadActions";

function failureToast(title: string, error: unknown, m: M) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

export async function newThreadOnBranch(
  thread: EnvironmentThreadShell,
  handleNewThread: NewThreadHandler,
  m: M,
) {
  const result = await settlePromise(() =>
    handleNewThread(scopeProjectRef(thread.environmentId, thread.projectId), {
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      envMode: thread.worktreePath ? "worktree" : "local",
      startFromOrigin: false,
      environmentSelection: "manual",
    }),
  );
  if (result._tag === "Failure") {
    failureToast(m(msg("Could not create thread")), squashAtomCommandFailure(result), m);
  }
}

export interface ThreadActionMenuTarget {
  readonly threadRef: ScopedThreadRef;
  /** Omitted where no inline title editor is rendered; the rename item is then disabled. */
  readonly onStartRename?: ((title: string) => void) | undefined;
  /** Only from the open thread, whose messages it searches. */
  readonly onFind?: ((threadRef: ScopedThreadRef) => void) | undefined;
  /** Only for the open thread, which is what the shortcuts act on. */
  readonly shortcutLabel?: ThreadActionMenuState["shortcutLabel"];
}

/** Opens any thread's menu and runs what is picked, for every surface that offers thread actions. */
export function useThreadActionMenu() {
  const m = useMessages();
  const router = useRouter();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    confirmAndUnpinThread,
    setThreadAutoSettle,
    archiveThread,
    deleteThread,
    markThreadUnread,
    turnThreadIntoProject,
  } = useThreadActions();
  const setThreadGroups = useSetThreadGroups();
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const handleNewThread = useNewThreadHandler();
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const threadPopoutWindowsEnabled = useClientSettings((s) => s.threadPopoutWindowsEnabled);
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onError: (error) => failureToast(m(msg("Failed to copy path")), error, m),
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: (error) => failureToast(m(msg("Failed to copy branch")), error, m),
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onError: (error) => failureToast(m(msg("Failed to copy thread ID")), error, m),
  });

  /** The thread's menu as of now, and a runner for its actions. Null until the thread loads. */
  const readMenu = ({
    threadRef,
    onStartRename,
    onFind,
    shortcutLabel,
  }: ThreadActionMenuTarget) => {
    const thread = readThreadShell(threadRef);
    if (!thread) return null;
    const now = new Date();
    const configLoaded = readEnvironmentServerConfigLoaded(threadRef.environmentId);
    const supports = {
      settlement: configLoaded && !isPersistentBotChat(thread.id),
      autoSettleOptOut:
        !isPersistentBotChat(thread.id) &&
        readEnvironmentSupportsAutoSettleOptOut(threadRef.environmentId),
      snooze: configLoaded,
      pinning: configLoaded,
      titleRegeneration: configLoaded,
    };
    const isRegeneratingTitle = thread.titleRegeneration != null;
    const snoozePresets = resolveSnoozePresets(now, timestampFormat, threadRef.environmentId, m);
    const groups = joinableGroups([thread]);
    // The menu item the user reads decides the action, also when the pop-out closes meanwhile.
    const wasPoppedOut = isThreadPoppedOut(threadRef);
    const splitInMainWindow = !wasPoppedOut && focusedThreadPopout() === undefined;
    const items = buildThreadActionMenuItems(
      {
        canOperate: readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope),
        canTriage: threadTriagePermitted(threadRef.environmentId),
        canFind: onFind !== undefined,
        // With Labs off, an open window still offers its way back.
        canPopout: threadPopoutsSupported && (threadPopoutWindowsEnabled || wasPoppedOut),
        isPoppedOut: wasPoppedOut,
        // These act on the main window's layout, where a popped-out thread shows only its
        // placeholder. A pop-out's own panes open from its split view button.
        splitMenuItems:
          splitInMainWindow && isSplitPaneThread(thread)
            ? buildSplitContextMenuItems(
                {
                  kind: "thread",
                  environmentId: threadRef.environmentId,
                  threadId: threadRef.threadId,
                },
                m,
              )
            : [],
        canRename: onStartRename !== undefined,
        ...(groups ? { grouped: !!thread.group, groups } : {}),
        branch: thread.branch ?? null,
        isPinned: thread.pinnedAt != null,
        isSettled: supports.settlement && thread.settledOverride === "settled",
        autoSettleEnabled: thread.autoSettleDisabledAt == null,
        isSnoozed: supports.snooze && effectiveSnoozed(thread, { now: now.toISOString() }),
        canSnoozeNow: canSnooze(thread, { now: now.toISOString() }),
        isRegeneratingTitle,
        isRunning: !threadRuntimeCanArchive(thread.runtime),
        hasCompletedRun: canMarkLatestRunUnread(thread.latestRun, thread.source),
        supports,
        snoozePresets,
        canShareWithGuest: appAtomRegistry.get(canShareWithGuestAtom(threadRef.environmentId)),
        canShareOnTeamRelay: appAtomRegistry.get(canShareOnTeamRelayAtom(threadRef.environmentId)),
        canMoveWorkspace: canMoveThreadWorkspace(thread),
        canContinueElsewhere:
          threadCanStartHandoff(thread.handoff) && readCanMoveThreads(threadRef.environmentId),
        canTurnIntoProject: canTurnThreadIntoProject(threadRef),
        confirmsDelete: confirmThreadDelete,
        ...(shortcutLabel ? { shortcutLabel } : {}),
      },
      m,
    );
    const run = async (action: ThreadActionMenuId) => {
      const api = readLocalApi();
      if (!api) return;
      if (
        threadActionRequiresOperate(action) &&
        !(isThreadTriageAction(action)
          ? threadTriagePermitted(threadRef.environmentId)
          : readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope))
      ) {
        failureToast(
          m(msg("Thread action unavailable")),
          new Error(m(msg("This connection cannot change threads."))),
          m,
        );
        return;
      }
      if (action.startsWith("snooze:")) {
        const preset =
          action === "snooze:custom"
            ? await requestCustomSnooze()
            : pickSnoozePreset(
                snoozePresets,
                action.slice("snooze:".length),
                timestampFormat,
                threadRef.environmentId,
                m,
              );
        if (!preset || snoozeAndAdvance(threadRef, preset)) return;
        const result = await snoozeThread(threadRef, preset.snoozedUntil);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          failureToast(m(msg("Failed to snooze thread")), squashAtomCommandFailure(result), m);
        }
        return;
      }
      if (action.startsWith("group:")) {
        // Read again: a group can be renamed or removed while the menu is open.
        const group = joinableGroups([thread])?.find((g) => g.id === action.slice("group:".length));
        if (group) void setThreadGroups([{ thread, group }]);
        return;
      }
      const reportFailure = async (
        title: string,
        run: () => Promise<AtomCommandResult<unknown, unknown>>,
      ) => {
        const result = await run();
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          failureToast(title, squashAtomCommandFailure(result), m);
        }
      };
      switch (action) {
        case "group":
          openThreadGroupDialog({ kind: "add", threads: [thread] });
          return;
        case "ungroup":
          void setThreadGroups(ungrouped([thread]));
          return;
        case "find":
          onFind?.(threadRef);
          return;
        case "open-in-split":
        case "open-in-split-below":
        case "replace-focused-pane":
        case "focus-split-pane":
        case "close-split-pane":
          if (isSplitContextAction(action)) {
            runSplitContextMenuAction(
              action,
              {
                kind: "thread",
                environmentId: threadRef.environmentId,
                threadId: threadRef.threadId,
              },
              thread.title,
            );
          }
          return;
        case "popout":
          if (!wasPoppedOut) {
            popOutThread(threadRef, m);
            return;
          }
          closeThreadPopout(threadRef);
          // The thread comes into view in the main window. Chosen in the pop-out, its router
          // also brings that window to the front.
          void router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          });
          return;
        case "project-settings": {
          const projects = readProjects();
          const project = projects.find(
            (candidate) =>
              candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
          );
          if (!project) return;
          const logicalProjectKeyByPhysicalKey = buildPhysicalToLogicalProjectKeyMap({
            projects,
            settings: projectGroupingSettings,
            primaryEnvironmentId,
          });
          const projectKey =
            logicalProjectKeyByPhysicalKey.get(derivePhysicalProjectKey(project)) ??
            deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings);
          void router.navigate({
            to: "/projects/$projectKey",
            params: { projectKey },
          });
          return;
        }
        case "new-thread-on-branch":
          return newThreadOnBranch(thread, handleNewThread, m);
        case "settle":
          if (settleAndAdvance(threadRef)) return;
          await reportFailure(m(msg("Failed to settle thread")), () => settleThread(threadRef));
          return;
        case "unsettle":
          await reportFailure(m(msg("Failed to un-settle thread")), () =>
            unsettleThread(threadRef),
          );
          return;
        case "unsnooze":
          await reportFailure(m(msg("Failed to wake thread")), () => unsnoozeThread(threadRef));
          return;
        case "pin":
          await reportFailure(m(msg("Failed to pin thread")), () => pinThread(threadRef));
          return;
        case "unpin": {
          await reportFailure(m(msg("Failed to unpin thread")), () =>
            confirmAndUnpinThread(threadRef),
          );
          return;
        }
        case "auto-settle:enabled":
        case "auto-settle:disabled":
          await reportFailure(m(msg("Failed to update auto-settle")), () =>
            setThreadAutoSettle(threadRef, action === "auto-settle:enabled"),
          );
          return;
        case "rename":
          onStartRename?.(thread.title);
          return;
        case "regenerate-title": {
          if (isRegeneratingTitle) return;
          const toast = titleRegenerationToast(
            [
              await regenerateThreadTitle({
                environmentId: threadRef.environmentId,
                input: { threadId: threadRef.threadId },
              }),
            ],
            m,
          );
          if (toast) toastManager.add(toast);
          return;
        }
        case "mark-unread":
          markThreadUnread(threadRef);
          return;
        case "move-workspace":
          openThreadWorkspaceDialog(threadRef, "project");
          return;
        case "continue-elsewhere":
          openThreadHandoffDialog(threadRef);
          return;
        case "share-guest":
          openGuestShareDialog(threadRef);
          return;
        case "share-team-relay":
          openTeamRelayShareDialog(threadRef);
          return;
        case "turn-into-project": {
          const result = await turnThreadIntoProject(threadRef);
          if (result._tag === "Success") {
            toastManager.add({
              type: "success",
              title: m(msg("Project created")),
              description: thread.title,
            });
          } else if (!isAtomCommandInterrupted(result)) {
            failureToast(
              m(msg("Could not turn thread into a project")),
              squashAtomCommandFailure(result),
              m,
            );
          }
          return;
        }
        case "copy-path": {
          const workspacePath =
            thread.worktreePath ??
            readProjects().find(
              (candidate) =>
                candidate.environmentId === thread.environmentId &&
                candidate.id === thread.projectId,
            )?.workspaceRoot;
          if (!workspacePath) {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: m(msg("Path unavailable")),
                description: m(msg("This thread does not have a workspace path to copy.")),
              }),
            );
            return;
          }
          copyPathToClipboard(workspacePath, { path: workspacePath });
          return;
        }
        case "copy-branch":
          if (thread.branch) {
            copyBranchToClipboard(thread.branch, { branch: thread.branch });
          }
          return;
        case "copy-thread":
          void copyThreadReference(
            threadChipCopyTarget(threadRef, thread.title, configuredHostedAppUrl(), m),
          );
          return;
        case "copy-thread-id":
          copyThreadIdToClipboard(thread.id, { threadId: thread.id });
          return;
        case "archive": {
          if (confirmThreadArchive) {
            const confirmed = await settlePromise(() =>
              api.dialogs.confirm(m(msg`Archive thread "${{ title: thread.title }}"?`)),
            );
            if (confirmed._tag === "Failure" || !confirmed.value) return;
          }
          let didArchive = false;
          const result = await archiveThread(threadRef, {
            onArchived: () => {
              didArchive = true;
            },
          });
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            failureToast(
              didArchive
                ? m(msg("Thread archived, but navigation failed"))
                : m(msg("Failed to archive thread")),
              squashAtomCommandFailure(result),
              m,
            );
          }
          return;
        }
        case "delete": {
          if (confirmThreadDelete) {
            const confirmed = await settlePromise(() =>
              api.dialogs.confirm(
                [
                  m(msg`Delete thread "${{ title: thread.title }}"?`),
                  m(msg("This permanently clears conversation history for this thread.")),
                ].join("\n"),
                { variant: "destructive" },
              ),
            );
            if (confirmed._tag === "Failure" || !confirmed.value) return;
          }
          const deleted = await deleteThread(threadRef);
          if (
            deleted._tag === "Failure" &&
            !isAtomCommandInterrupted(deleted) &&
            // A missing thread means cleanup failed after deletion; deleteThread already toasted that failure.
            readThreadShell(threadRef) !== null
          ) {
            failureToast(m(msg("Failed to delete thread")), squashAtomCommandFailure(deleted), m);
          }
          return;
        }
        default:
          return;
      }
    };
    return { items, run };
  };

  const openMenu = (
    target: ThreadActionMenuTarget,
    position: { x: number; y: number },
    source?: ContextMenuSource,
  ) => {
    void (async () => {
      const api = readLocalApi();
      if (!api) return;
      const menu = readMenu(target);
      if (!menu) {
        failureToast(
          m(msg("Thread actions unavailable")),
          new Error(m(msg("This thread has not loaded yet."))),
          m,
        );
        return;
      }
      const clicked = await settlePromise(() => api.contextMenu.show(menu.items, position, source));
      if (clicked._tag === "Failure" || clicked.value === null) return;
      await menu.run(clicked.value);
    })();
  };

  const closeMenu = () => {
    void readLocalApi()?.contextMenu.close();
  };

  return { openMenu, closeMenu, readMenu };
}
