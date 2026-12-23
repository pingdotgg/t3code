import { useMessages, msg } from "gt-react";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";

import type { ToolCallDiffTarget } from "../../diffPanelStore";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { useStableCallback } from "../../hooks/useStableCallback";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import type { DeviceServiceState } from "@t3tools/contracts/device";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { sideThreadComposer, sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import { readThreadShell } from "../../state/entities";
import {
  threadChangedRepositories,
  threadGitRepositories,
} from "@t3tools/client-runtime/state/thread-repositories";
import { filesystemEnvironment } from "../../state/filesystem";
import { environmentThreadDetails } from "../../state/threads";
import { vcsEnvironment } from "../../state/vcs";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadRepositoryPins } from "../../threadRepositoryPinsStore";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useEffect, useRef } from "react";
import type * as Atom from "effect/reactivity/Atom";
import { waitForQuerySettled } from "../../state/waitForQuerySettled";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  checkoutPathForRepositoryChanges,
  repositoryChangesShouldClearBase,
  selectThreadDisplayedGitRepositoryPath,
  selectThreadGitRepositoryPath,
  selectThreadLastDisplayedGitRepositoryPath,
  useDiffPanelSessionStore,
  useDiffPanelStore,
} from "../../diffPanelStore";
import { type ThreadPanelPresentation } from "../../rightPanelLayout";
import {
  selectSelectedRightPanelSurface,
  selectThreadPanelOpen,
  selectThreadRightPanelState,
  type FileTabMode,
  type RightPanelSurface,
  useRightPanelStore,
  withPullRequestUrlHost,
} from "../../rightPanelStore";
import { closeRightPanel } from "../../lib/closeRightPanel";
import { requestWorkspaceContentFocus, requestWorkspaceFocus } from "../../lib/workspaceFocus";
import { readThreadPreviewState, setActivePreviewTab } from "../../previewStateStore";
import { isBrowserSettingsReadError } from "../../browser/openFileInPreview";
import { addBrowserSurface } from "../preview/addBrowserSurface";
import { focusActivePanelTerminal, focusTerminal } from "../../lib/terminalFocus";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { subscribePreviewAction } from "../preview/previewActionBus";
import { dockFloatingPreviewInPanel, panelBrowserTabId } from "../preview/agentOpenedPreviews";
import type { threadPullRequestPanelTarget } from "../pullRequest/pullRequestDetail.logic";
import { readLoadedDeviceState } from "../../state/device";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { openDeviceSetupDialog } from "./ChatOverlayHosts";
import { previewEnvironment } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ChatShortcutCommands } from "./useChatShortcuts";
interface RightPanelActionsInput {
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly activeProject: EnvironmentProject | null;
  readonly activeRightPanelSurface: RightPanelSurface | null;
  readonly serverSettings: ServerSettings | null;
  readonly pullRequestPanelTarget: ReturnType<typeof threadPullRequestPanelTarget> | null;
  readonly threadPanelPresentation: ThreadPanelPresentation;
  readonly isServerThread: boolean;
  /** A side chat pane; the main view already answers preview bus actions. */
  readonly embedded: boolean;
  /** The thread has a diff to show: a Git folder, tracked repositories, or a task folder. */
  readonly diffAvailable: boolean;
  readonly browserAvailable: boolean;
  readonly canOperatePreview: boolean;
  readonly diffOpen: boolean;
  readonly previewPanelOpen: boolean;
  readonly rightPanelOpen: boolean;
  readonly canMaximizeRightPanel: boolean;
  readonly rightPanelMaximized: boolean;
  readonly supportsPullRequests: boolean;
  readonly pullRequestsSurfaceAvailable: boolean;
  readonly subagentsSurfaceAvailable: boolean;
  readonly gitCwd: string | null;
  readonly activeProjectCwd: string | null;
  readonly onDiffPanelOpen: (() => void) | undefined;
}

type RepositoryQueryAtom = Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>;

type ImplicitGitRepository =
  | { readonly state: "ready"; readonly path: string | null }
  | { readonly state: "pending"; readonly atoms: ReadonlyArray<RepositoryQueryAtom> }
  | { readonly state: "unknown" };

function queryValue<A, E>(result: AsyncResult.AsyncResult<A, E>): A | null {
  return AsyncResult.getOrElse(result, () => null);
}

/** Checkout Diff would show when no repository path is saved. */
function readImplicitGitRepositoryPath(input: {
  readonly ref: ScopedThreadRef;
  readonly project: EnvironmentProject | null;
  readonly gitCwd: string | null;
  readonly isServerThread: boolean;
}): ImplicitGitRepository {
  const shell = readThreadShell(input.ref);
  const worktreePath = shell?.worktreePath ?? null;
  const threadCwd = worktreePath ?? input.project?.workspaceRoot ?? input.gitCwd;
  const pending: RepositoryQueryAtom[] = [];
  if (threadCwd !== null) {
    const statusAtom = vcsEnvironment.status({
      environmentId: input.ref.environmentId,
      input: { cwd: threadCwd },
    });
    const statusResult = appAtomRegistry.get(statusAtom);
    const status = queryValue(statusResult);
    if (status === null) {
      if (statusResult.waiting) {
        pending.push(statusAtom as RepositoryQueryAtom);
      } else {
        return { state: "unknown" };
      }
    } else if (status.isRepo) {
      return { state: "ready", path: null };
    }
  }

  const tracksFolders = (input.project?.trackedFolders?.length ?? 0) > 0;
  const taskFolderAtom =
    input.isServerThread && worktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: input.ref.environmentId,
          input: { worktreePath },
        })
      : null;
  const foldersAtom =
    tracksFolders && worktreePath === null && input.project !== null
      ? filesystemEnvironment.listFolders({
          environmentId: input.ref.environmentId,
          input: { projectId: input.project.id },
        })
      : null;
  const taskFolderResult = taskFolderAtom === null ? null : appAtomRegistry.get(taskFolderAtom);
  const foldersResult = foldersAtom === null ? null : appAtomRegistry.get(foldersAtom);
  const taskFolder = taskFolderResult === null ? null : queryValue(taskFolderResult);
  const folders = foldersResult === null ? null : queryValue(foldersResult);
  if (taskFolderAtom !== null && taskFolderResult !== null && taskFolder === null) {
    if (taskFolderResult.waiting) pending.push(taskFolderAtom as RepositoryQueryAtom);
    else return { state: "unknown" };
  }
  if (foldersAtom !== null && foldersResult !== null && folders === null) {
    if (foldersResult.waiting) pending.push(foldersAtom as RepositoryQueryAtom);
    else return { state: "unknown" };
  }
  const structure = input.isServerThread
    ? appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(input.ref))
    : null;
  if (pending.length > 0) return { state: "pending", atoms: pending };
  if (input.isServerThread && structure === null) return { state: "unknown" };

  return {
    state: "ready",
    path:
      threadGitRepositories({
        changed: structure === null ? [] : threadChangedRepositories(structure.projection),
        taskFolder: taskFolder?.taskFolder ?? null,
        folders: folders?.folders ?? null,
        threadCwd,
        pinned: readThreadRepositoryPins(input.ref),
      })[0]?.repositoryPath ?? null,
  };
}

export function needsDeviceSetup(
  loadedState: Pick<DeviceServiceState, "onboardingCompleted" | "hostStatus"> | null,
  serverSettings: Pick<ServerSettings, "enableDeviceSupport" | "deviceOnboardingCompleted"> | null,
): boolean {
  return loadedState !== null
    ? !loadedState.onboardingCompleted || loadedState.hostStatus === "disabled"
    : !serverSettings?.enableDeviceSupport || !serverSettings.deviceOnboardingCompleted;
}

/**
 * Opening, closing, and arranging the right panel's surfaces: browser, diff, files, pull
 * requests, device, and terminal tabs.
 */
export function useRightPanelActions(input: RightPanelActionsInput) {
  const m = useMessages();
  const {
    activeThreadRef,
    activeProject,
    activeRightPanelSurface,
    serverSettings,
    pullRequestPanelTarget,
    threadPanelPresentation,
    isServerThread,
    embedded,
    diffAvailable,
    browserAvailable,
    canOperatePreview,
    diffOpen,
    previewPanelOpen,
    rightPanelOpen,
    canMaximizeRightPanel,
    rightPanelMaximized,
    supportsPullRequests,
    pullRequestsSurfaceAvailable,
    subagentsSurfaceAvailable,
    gitCwd,
    activeProjectCwd,
    onDiffPanelOpen,
  } = input;

  // The window that shows this chat, whose panel and focus these actions move.
  const view = useOwnerWindow();
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const repositoryChangesWait = useRef<AbortController | null>(null);
  const onToggleDiff = () => {
    if (!activeThreadRef) return false;
    const { byThreadKey, open, close } = useRightPanelStore.getState();
    const { surfaces } = selectThreadRightPanelState(byThreadKey, activeThreadRef);
    // Without a Git diff, only a retained tool-call diff still has something to show.
    const retainsToolCallDiff =
      surfaces.some((surface) => surface.kind === "diff") &&
      useDiffPanelStore.getState().byThreadKey[scopedThreadKey(activeThreadRef)]?.kind ===
        "tool-call";
    if (!diffAvailable && !diffOpen && !retainsToolCallDiff) return false;
    if (diffOpen) return close(activeThreadRef);
    onDiffPanelOpen?.();
    open(activeThreadRef, "diff");
  };
  const onToggleDiffStable = useStableCallback(onToggleDiff);
  const createBrowserSurface = (profileId?: string, duplicateFrom?: PreviewSessionSnapshot) => {
    if (!activeThreadRef || !canOperatePreview) return;
    void addBrowserSurface({
      threadRef: activeThreadRef,
      openPreview,
      ...(profileId === undefined ? {} : { profileId }),
      ...(duplicateFrom === undefined ? {} : { duplicateFrom }),
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      if (isBrowserSettingsReadError(error)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Unable to open browser")),
            description: errorDisplayMessage(error, m) ?? error.message,
          }),
        );
      }
    });
  };
  const duplicateBrowserSurface = (surface: RightPanelSurface) => {
    if (!activeThreadRef || surface.kind !== "preview" || !surface.resourceId) return;
    const snapshot = readThreadPreviewState(activeThreadRef).sessions[surface.resourceId];
    if (snapshot) createBrowserSurface(undefined, snapshot);
  };
  const duplicateBrowserSurfaceStable = useStableCallback(duplicateBrowserSurface);
  const createBrowserSurfaceStable = useStableCallback(createBrowserSurface);
  const addDiffSurface = () => {
    if (!activeThreadRef || !diffAvailable) return;
    useDiffPanelStore.getState().selectDefaultScope(activeThreadRef);
    useRightPanelStore.getState().open(activeThreadRef, "diff");
    onDiffPanelOpen?.();
  };
  const addDiffSurfaceStable = useStableCallback(addDiffSurface);
  const openChangesFromThreadPanel = () => {
    addDiffSurface();
  };
  const openChangesFromThreadPanelStable = useStableCallback(openChangesFromThreadPanel);
  const openRepositoryChangesFromThreadPanel = (repositoryPath: string) => {
    if (!activeThreadRef || !diffAvailable) return;
    const store = useDiffPanelStore.getState();
    const savedPath = selectThreadGitRepositoryPath(store, activeThreadRef);
    const displayedPath = selectThreadDisplayedGitRepositoryPath(
      useDiffPanelSessionStore.getState(),
      activeThreadRef,
    );
    const lastDisplayedPath = selectThreadLastDisplayedGitRepositoryPath(store, activeThreadRef);
    // Prefer the checkout on screen. A stale saved path can name a repository that left the list.
    // A plain folder can show its first repository without saving that path.
    const identityKnown =
      displayedPath !== undefined || lastDisplayedPath !== undefined || savedPath !== null;
    const implicit = identityKnown
      ? null
      : readImplicitGitRepositoryPath({
          ref: activeThreadRef,
          project: activeProject,
          gitCwd,
          isServerThread,
        });
    const currentPath = checkoutPathForRepositoryChanges({
      displayedPath,
      lastDisplayedPath,
      savedPath,
      implicitPath: implicit?.state === "ready" ? implicit.path : undefined,
    });
    if (repositoryChangesShouldClearBase(currentPath, repositoryPath)) {
      store.selectBranchBaseRef(activeThreadRef, null);
    }
    store.selectGitRepository(activeThreadRef, repositoryPath);
    store.selectGitScope(
      activeThreadRef,
      store.defaultScope === "unstaged" ? "unstaged" : "branch",
    );
    useRightPanelStore.getState().open(activeThreadRef, "diff");
    onDiffPanelOpen?.();
    repositoryChangesWait.current?.abort();
    repositoryChangesWait.current = null;
    if (implicit?.state !== "pending") return;
    const controller = new AbortController();
    repositoryChangesWait.current = controller;
    const threadRef = activeThreadRef;
    void Promise.all(
      implicit.atoms.map((atom) =>
        waitForQuerySettled({
          registry: appAtomRegistry,
          atom,
          signal: controller.signal,
          settle: (value) => (value === null ? undefined : true),
        }),
      ),
    ).then((results) => {
      if (controller.signal.aborted || results.some((result) => result === undefined)) return;
      if (
        selectThreadGitRepositoryPath(useDiffPanelStore.getState(), threadRef) !== repositoryPath
      ) {
        return;
      }
      const resolved = readImplicitGitRepositoryPath({
        ref: threadRef,
        project: activeProject,
        gitCwd,
        isServerThread,
      });
      if (resolved.state !== "ready") return;
      if (repositoryChangesShouldClearBase(resolved.path, repositoryPath)) {
        useDiffPanelStore.getState().selectBranchBaseRef(threadRef, null);
      }
    });
  };
  const openRepositoryChangesFromThreadPanelStable = useStableCallback(
    openRepositoryChangesFromThreadPanel,
  );
  const addFilesSurface = () => {
    if (!activeThreadRef || !activeProject) return;
    useRightPanelStore.getState().open(activeThreadRef, "files");
  };
  const addFilesSurfaceStable = useStableCallback(addFilesSurface);
  const addPullRequestsSurface = () => {
    if (!activeThreadRef || !pullRequestsSurfaceAvailable) return;
    useRightPanelStore.getState().open(activeThreadRef, "pull-requests");
  };
  const addPullRequestsSurfaceStable = useStableCallback(addPullRequestsSurface);
  const addSubagentsSurface = () => {
    if (!activeThreadRef || !subagentsSurfaceAvailable) return;
    useRightPanelStore.getState().open(activeThreadRef, "subagents");
  };
  const addSubagentsSurfaceStable = useStableCallback(addSubagentsSurface);
  const addDeviceSurface = () => {
    if (!activeThreadRef) return;
    if (needsDeviceSetup(readLoadedDeviceState(activeThreadRef.environmentId), serverSettings)) {
      openDeviceSetupDialog(scopedThreadKey(activeThreadRef));
      return;
    }
    useRightPanelStore.getState().open(activeThreadRef, "device");
  };
  const addDeviceSurfaceStable = useStableCallback(addDeviceSurface);
  const openFileSurface = (relativePath: string, tabMode?: FileTabMode) => {
    if (!activeThreadRef || !activeProject) return;
    useRightPanelStore.getState().openFile(activeThreadRef, relativePath, undefined, tabMode);
  };
  const openFileSurfaceStable = useStableCallback(openFileSurface);
  const keepFileSurface = (relativePath: string) => {
    if (!activeThreadRef) return;
    useRightPanelStore.getState().keepFile(activeThreadRef, relativePath);
  };
  const keepFileSurfaceStable = useStableCallback(keepFileSurface);
  const closePreviewPanel = () => {
    if (activeThreadRef) closeRightPanel(activeThreadRef, activeRightPanelSurface);
  };
  const closePreviewPanelStable = useStableCallback(closePreviewPanel);
  const togglePreviewPanel = () => {
    if (!activeThreadRef || !browserAvailable) return;
    if (previewPanelOpen) {
      closePreviewPanel();
      return;
    }
    if (!canOperatePreview) return;
    const panelSurface = selectSelectedRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      activeThreadRef,
    );
    const tabId = panelBrowserTabId(
      readThreadPreviewState(activeThreadRef),
      panelSurface?.kind === "preview" ? panelSurface.resourceId : null,
    );
    if (tabId) {
      useRightPanelStore.getState().openBrowser(activeThreadRef, tabId);
      dockFloatingPreviewInPanel(activeThreadRef);
    } else {
      createBrowserSurface();
    }
  };
  const togglePreviewPanelStable = useStableCallback(togglePreviewPanel);
  const activateRightPanelSurface = (surface: RightPanelSurface) => {
    if (!activeThreadRef) return;
    useRightPanelStore.getState().activateSurface(activeThreadRef, surface.id);
    dockFloatingPreviewInPanel(activeThreadRef);
    if (surface.kind === "preview" && surface.resourceId) {
      setActivePreviewTab(activeThreadRef, surface.resourceId);
    }
    if (surface.kind === "terminal") {
      focusTerminal(activeThreadRef, surface.activeTerminalId);
    }
    if (surface.kind === "thread") {
      const kind = sideThreadKindOf(
        readThreadShell(scopeThreadRef(activeThreadRef.environmentId, surface.threadId)),
      );
      // A thread with no composer, or one not known yet, takes focus as any other tab does.
      requestWorkspaceFocus(
        kind !== null && sideThreadComposer(kind) === "composer"
          ? {
              area: "panel",
              selector: `[data-side-chat-pane="${CSS.escape(surface.threadId)}"] [data-workspace-area="composer"] [contenteditable="true"]`,
            }
          : { area: "panel" },
      );
    }
    if (surface.kind === "diff" && !diffOpen) {
      onDiffPanelOpen?.();
    }
  };
  const activateRightPanelSurfaceStable = useStableCallback(activateRightPanelSurface);
  const toggleRightPanel = () => {
    if (!activeThreadRef) return;
    if (rightPanelOpen) {
      closePreviewPanel();
      return;
    }
    useRightPanelStore.getState().toggleVisibility(activeThreadRef, view !== window);
    dockFloatingPreviewInPanel(activeThreadRef);
    focusActivePanelTerminal(activeThreadRef);
  };
  const toggleRightPanelStable = useStableCallback(toggleRightPanel);
  const toggleThreadPanel = () => {
    if (!activeThreadRef) return;
    const store = useRightPanelStore.getState();
    if (threadPanelPresentation === "inline") {
      const open = selectThreadPanelOpen(
        store.threadPanelVisibilityByThreadKey,
        activeThreadRef,
        "inline",
      );
      if (!open) requestWorkspaceFocus({ area: "details" }, view.document);
      else if (view.document.activeElement?.closest('[data-workspace-area="details"]'))
        requestWorkspaceContentFocus(view.document);
    }
    store.toggleThreadPanel(activeThreadRef, threadPanelPresentation);
  };
  const toggleThreadPanelStable = useStableCallback(toggleThreadPanel);
  const toggleRightPanelMaximized = () => {
    if (!activeThreadRef) return;
    if (!rightPanelOpen) {
      // A closed panel opens straight into maximized.
      requestWorkspaceFocus({ area: "panel" }, view.document);
      useRightPanelStore.getState().requestMaximize(activeThreadRef);
      toggleRightPanel();
      return;
    }
    if (!canMaximizeRightPanel) return;
    if (!rightPanelMaximized) requestWorkspaceFocus({ area: "panel" }, view.document);
    useRightPanelStore.getState().setMaximized(activeThreadRef, !rightPanelMaximized);
  };
  const toggleRightPanelMaximizedStable = useStableCallback(toggleRightPanelMaximized);
  const moveRightPanelSurfaces = (surfaceIds: readonly string[], targetId: string) => {
    if (activeThreadRef)
      useRightPanelStore.getState().moveSurfaces(activeThreadRef, surfaceIds, targetId);
  };
  const moveRightPanelSurfacesStable = useStableCallback(moveRightPanelSurfaces);
  const copyRightPanelFilePath = (relativePath: string) => {
    const cwd = gitCwd ?? activeProjectCwd;
    const clipboardPath = formatFilePathForClipboard(
      cwd ? resolveWorkspaceFilePath(relativePath, cwd) : relativePath,
    );
    void writeTextToClipboard(clipboardPath).then(undefined, (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to copy path")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
    });
  };
  const copyRightPanelFilePathStable = useStableCallback(copyRightPanelFilePath);
  const addPullRequestSurface = () => {
    if (!supportsPullRequests || activeThreadRef === null || pullRequestPanelTarget === null)
      return;
    useRightPanelStore
      .getState()
      .openPullRequest(activeThreadRef, withPullRequestUrlHost(pullRequestPanelTarget));
  };
  const addPullRequestSurfaceStable = useStableCallback(addPullRequestSurface);
  const onOpenToolDiffStable = useStableCallback((target: ToolCallDiffTarget) => {
    if (!isServerThread || !activeThreadRef) return;
    useDiffPanelStore.getState().selectToolCall(activeThreadRef, target);
    useRightPanelStore.getState().open(activeThreadRef, "diff");
    onDiffPanelOpen?.();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- abort the listing wait if this chat unmounts before the checkout is known
  useEffect(() => () => repositoryChangesWait.current?.abort(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the preview action bus to toggle the preview panel
  useEffect(
    () =>
      embedded
        ? undefined
        : subscribePreviewAction((action) => {
            if (action === "toggle-panel") togglePreviewPanelStable();
          }, view),
    [embedded, togglePreviewPanelStable, view],
  );

  const shortcuts = {
    "rightPanel.toggle": () => toggleRightPanel(),
    "rightPanel.toggleMaximized": ({ event }) => {
      if (!event.repeat) toggleRightPanelMaximized();
    },
    "threadPanel.toggle": () => toggleThreadPanel(),
    "diff.toggle": () => onToggleDiff(),
  } satisfies ChatShortcutCommands;

  return {
    shortcuts,
    activateRightPanelSurfaceStable,
    addDeviceSurfaceStable,
    addDiffSurfaceStable,
    addFilesSurfaceStable,
    addPullRequestSurfaceStable,
    addPullRequestsSurfaceStable,
    addSubagentsSurfaceStable,
    closePreviewPanelStable,
    copyRightPanelFilePathStable,
    createBrowserSurface,
    createBrowserSurfaceStable,
    duplicateBrowserSurfaceStable,
    keepFileSurfaceStable,
    moveRightPanelSurfacesStable,
    onOpenToolDiffStable,
    onToggleDiffStable,
    openChangesFromThreadPanelStable,
    openRepositoryChangesFromThreadPanelStable,
    openFileSurfaceStable,
    toggleRightPanelMaximizedStable,
    toggleRightPanelStable,
    toggleThreadPanelStable,
  };
}
