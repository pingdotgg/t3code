import { focusActivePanelTerminal } from "../../lib/terminalFocus";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { msg } from "gt-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import type { ToolCallDiffTarget } from "../../diffPanelStore";
import { AuthTerminalOperateScope } from "@t3tools/contracts";
import { useEnvironmentScope } from "../../state/session";
import { useEffect } from "react";
import { useLayoutPane, useLayoutPaneOwnsThreadRef } from "../../layout/layoutPaneContext";
import { registerLayoutOpenBesideAction, type LayoutBesideKind } from "../../layout/layoutActions";
import { holdLayoutSurfacePlacement, openLayoutSurfaceAt } from "../../layout/surfaceSync";
import { getLayoutBehavior } from "../../layout/layoutBehavior";
import {
  toggleThreadSidePane,
  toggleThreadSidePaneFill,
  toggleThreadSurfaceTab,
} from "../../layout/openRules";
import type { useChatTerminalActions } from "./useChatTerminalActions";
import { isPreviewSupportedInRuntime } from "../../previewStateStore";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ThreadPreviewState } from "../../previewStateStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  type DeviceServiceState,
  type ScopedThreadRef,
  type PreviewSessionSnapshot,
  type ServerSettings,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useDiffPanelStore } from "../../diffPanelStore";
import { type ThreadPanelPresentation } from "../../rightPanelLayout";
import {
  withoutConversationSurfaces,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectSelectedRightPanelSurface,
  selectThreadPanelOpen,
  selectThreadRightPanelState,
  type RightPanelSurface,
  useRightPanelStore,
  withPullRequestUrlHost,
} from "../../rightPanelStore";
import { requestWorkspaceContentFocus, requestWorkspaceFocus } from "../../lib/workspaceFocus";
import { isBrowserSettingsReadError } from "../../browser/openFileInPreview";
import { addBrowserSurface } from "../preview/addBrowserSurface";
import { subscribePreviewAction } from "../preview/previewActionBus";
import {
  dockFloatingPreviewInPanel,
  floatPanelSurfaceOnClose,
  panelBrowserTabId,
  panelSurfaceMiniPlayerSource,
} from "../preview/agentOpenedPreviews";
import { getClientSettings } from "../../hooks/useSettings";
import type { threadPullRequestPanelTarget } from "../pullRequest/pullRequestDetail.logic";
import { readLoadedDeviceState } from "../../state/device";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { openDeviceSetupDialog } from "./ChatOverlayHosts";
import { previewEnvironment } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ChatShortcutCommands } from "./useChatShortcuts";
interface RightPanelActionsInput {
  readonly startTerminal: ReturnType<typeof useChatTerminalActions>["startTerminal"];
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly activeProject: EnvironmentProject | null;
  readonly activeRightPanelSurface: RightPanelSurface | null;
  readonly activePreviewState: ThreadPreviewState;
  readonly serverSettings: ServerSettings | null;
  readonly pullRequestPanelTarget: ReturnType<typeof threadPullRequestPanelTarget> | null;
  readonly threadPanelPresentation: ThreadPanelPresentation;
  readonly isServerThread: boolean;
  /** A side chat pane; the main view already answers preview bus actions. */
  readonly embedded: boolean;
  /** The thread has a diff to show: a Git folder, or turns that changed tracked repositories. */
  readonly diffAvailable: boolean;
  readonly browserAvailable: boolean;
  readonly canOperatePreview: boolean;
  readonly diffOpen: boolean;
  readonly previewPanelOpen: boolean;
  readonly supportsPullRequests: boolean;
  readonly pullRequestsSurfaceAvailable: boolean;
  readonly subagentsSurfaceAvailable: boolean;
  readonly onDiffPanelOpen: (() => void) | undefined;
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
 * Opens surface tabs beside the owning chat, including the palette's and header's
 * open-beside actions. Surface tabs own their rendering, arrangement, and closing.
 */
export function useRightPanelActions(input: RightPanelActionsInput) {
  const {
    startTerminal,
    activeThreadRef,
    activeProject,
    activeRightPanelSurface,
    activePreviewState,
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
    supportsPullRequests,
    pullRequestsSurfaceAvailable,
    subagentsSurfaceAvailable,
    onDiffPanelOpen,
  } = input;

  const view = useOwnerWindow();
  const layoutPane = useLayoutPane();
  const layoutPaneOwnsThreadRef = useLayoutPaneOwnsThreadRef();
  const ownsThread = view === window && (layoutPane.focused || layoutPane.related);
  const canOperateTerminal = useEnvironmentScope(
    activeThreadRef?.environmentId ?? null,
    AuthTerminalOperateScope,
  );
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const onToggleDiff = () => {
    if (!activeThreadRef) return false;
    const { byThreadKey } = useRightPanelStore.getState();
    const { surfaces } = selectThreadRightPanelState(byThreadKey, activeThreadRef);
    // Without a Git diff, only a retained tool-call diff still has something to show.
    const retainsToolCallDiff =
      surfaces.some((surface) => surface.kind === "diff") &&
      useDiffPanelStore.getState().byThreadKey[scopedThreadKey(activeThreadRef)]?.kind ===
        "tool-call";
    if (!diffAvailable && !diffOpen && !retainsToolCallDiff) return false;
    if (view !== window) {
      if (diffOpen) return useRightPanelStore.getState().close(activeThreadRef);
      onDiffPanelOpen?.();
      return useRightPanelStore.getState().open(activeThreadRef, "diff");
    }
    toggleThreadSurfaceTab(activeThreadRef, "diff", () => {
      const isDiffOpen =
        diffOpen ||
        selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, activeThreadRef) ===
          "diff";
      if (!isDiffOpen) onDiffPanelOpen?.();
      useRightPanelStore.getState().toggle(activeThreadRef, "diff");
    });
  };
  const onTogglePullRequests = () => {
    if (!isServerThread || !activeThreadRef) return;
    if (view !== window)
      return useRightPanelStore.getState().toggle(activeThreadRef, "pull-requests");
    toggleThreadSurfaceTab(activeThreadRef, "pull-requests", () => {
      useRightPanelStore.getState().toggle(activeThreadRef, "pull-requests");
    });
  };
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
    if (surface.kind !== "preview" || !surface.resourceId) return;
    const snapshot = activePreviewState.sessions[surface.resourceId];
    if (snapshot) createBrowserSurface(undefined, snapshot);
  };
  const duplicateBrowserSurfaceStable = useStableCallback(duplicateBrowserSurface);
  const addDiffSurface = () => {
    if (!activeThreadRef || !diffAvailable) return;
    useDiffPanelStore.getState().selectDefaultScope(activeThreadRef);
    useRightPanelStore.getState().open(activeThreadRef, "diff");
    onDiffPanelOpen?.();
  };
  const openChangesFromThreadPanel = () => {
    addDiffSurface();
  };
  const openChangesFromThreadPanelStable = useStableCallback(openChangesFromThreadPanel);
  const addFilesSurface = () => {
    if (!activeThreadRef || !activeProject) return;
    useRightPanelStore.getState().open(activeThreadRef, "files");
  };
  const addPullRequestsSurface = () => {
    if (!activeThreadRef || !pullRequestsSurfaceAvailable) return;
    useRightPanelStore.getState().open(activeThreadRef, "pull-requests");
  };
  const addSubagentsSurface = () => {
    if (!activeThreadRef || !subagentsSurfaceAvailable) return;
    useRightPanelStore.getState().open(activeThreadRef, "subagents");
  };
  const addDeviceSurface = () => {
    if (!activeThreadRef) return;
    if (needsDeviceSetup(readLoadedDeviceState(activeThreadRef.environmentId), serverSettings)) {
      openDeviceSetupDialog(
        scopedThreadKey(activeThreadRef),
        holdLayoutSurfacePlacement(activeThreadRef),
      );
      return;
    }
    useRightPanelStore.getState().open(activeThreadRef, "device");
  };
  const closePreviewPanel = () => {
    if (activeThreadRef) {
      const surface =
        activeRightPanelSurface ??
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, activeThreadRef);
      const source = panelSurfaceMiniPlayerSource(surface);
      if (source) {
        floatPanelSurfaceOnClose(activeThreadRef, source, {
          autoShowFloatingPreview: getClientSettings().browserAutoShowFloatingPreview,
          previewState: activePreviewState,
          deviceState:
            source.kind === "device" ? readLoadedDeviceState(activeThreadRef.environmentId) : null,
        });
      }
      useRightPanelStore.getState().close(activeThreadRef);
    }
  };
  const togglePreviewPanel = () => {
    if (!activeThreadRef || !browserAvailable) return;
    const isPreviewOpen =
      previewPanelOpen ||
      selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, activeThreadRef) ===
        "preview";
    if (isPreviewOpen) {
      closePreviewPanel();
      return;
    }
    if (!canOperatePreview) return;
    const panelSurface = selectSelectedRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      activeThreadRef,
    );
    const tabId = panelBrowserTabId(
      activePreviewState,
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
  const addPullRequestSurface = () => {
    if (!supportsPullRequests || activeThreadRef === null || pullRequestPanelTarget === null)
      return;
    useRightPanelStore
      .getState()
      .openPullRequest(activeThreadRef, withPullRequestUrlHost(pullRequestPanelTarget));
  };
  const pullRequestSurfaceAvailable = supportsPullRequests && pullRequestPanelTarget !== null;
  // Saved surfaces restore before this fallback (pen hJiZ5). The first use
  // opens Diff, or Files for a draft that cannot show a diff yet.
  const openSidePaneDefault = (): boolean => {
    if (!activeThreadRef) return false;
    const opensOn = getLayoutBehavior().sidePaneOpensOn;
    if ((opensOn === "diff" || opensOn === "last-used") && diffAvailable)
      return (addDiffSurface(), true);
    if ((opensOn === "files" || opensOn === "last-used") && activeProject)
      return (addFilesSurface(), true);
    if (opensOn === "browser" && isPreviewSupportedInRuntime()) {
      createBrowserSurface();
      return true;
    }
    if (opensOn === "pull-request" && pullRequestSurfaceAvailable) {
      addPullRequestSurface();
      return true;
    }
    return false;
  };
  const openSidePaneDefaultStable = useStableCallback(openSidePaneDefault);
  // "Open beside…" (palette, new tab page) reaches the focused chat's side
  // pane and terminal through this registration.
  const browserBesideAvailable = canOperatePreview && browserAvailable;
  const diffBesideAvailable = diffAvailable;
  const projectBesideAvailable = activeProject !== null;
  const besideAvailable = (() => {
    const available = new Set<LayoutBesideKind>();
    if (diffBesideAvailable) available.add("diff");
    if (projectBesideAvailable) available.add("files");
    if (projectBesideAvailable && canOperateTerminal) available.add("terminal");
    if (browserBesideAvailable) available.add("browser");
    if (pullRequestSurfaceAvailable) available.add("pull-request");
    if (pullRequestsSurfaceAvailable) available.add("pull-requests");
    if (subagentsSurfaceAvailable) available.add("subagents");
    if (activeThreadRef !== null) available.add("device");
    return available;
  })();
  const openBeside = (
    kind: LayoutBesideKind,
    paneId?: string | null,
    browserProfileId?: string,
  ) => {
    if (activeThreadRef === null) return;
    const targetPaneId = paneId === undefined ? layoutPane.paneId : paneId;
    const open = () => {
      if (kind === "diff") addDiffSurface();
      else if (kind === "files") addFilesSurface();
      else if (kind === "browser") createBrowserSurface(browserProfileId);
      else if (kind === "pull-request") addPullRequestSurface();
      else if (kind === "pull-requests") addPullRequestsSurface();
      else if (kind === "subagents") addSubagentsSurface();
      else if (kind === "device") addDeviceSurface();
      else
        startTerminal((threadRef, terminalId) =>
          useRightPanelStore.getState().openTerminal(threadRef, terminalId),
        );
    };
    // The palette opens the surface as a tab of its pane.
    if (targetPaneId === null) open();
    else openLayoutSurfaceAt(activeThreadRef, { kind: "pane", paneId: targetPaneId }, open);
  };
  const openBesideStable = useStableCallback(openBeside);
  const fillSidePaneStable = useStableCallback(() => {
    if (activeThreadRef !== null) {
      toggleThreadSidePaneFill(activeThreadRef, openSidePaneDefaultStable);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Expose only the focused pane actions to the imperative layout launcher and palette.
  useEffect(() => {
    if (!ownsThread) return;
    return registerLayoutOpenBesideAction({
      available: besideAvailable,
      open: openBesideStable,
      fillSidePane: fillSidePaneStable,
    });
  }, [besideAvailable, ownsThread, openBesideStable, fillSidePaneStable]);

  const onOpenToolDiffStable = useStableCallback((target: ToolCallDiffTarget) => {
    if (!isServerThread || !activeThreadRef) return;
    useDiffPanelStore.getState().selectToolCall(activeThreadRef, target);
    useRightPanelStore.getState().open(activeThreadRef, "diff");
    onDiffPanelOpen?.();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the preview action bus to toggle the preview panel
  useEffect(
    () =>
      subscribePreviewAction((action) => {
        if (embedded || !layoutPaneOwnsThreadRef.current) return;
        if (action === "toggle-panel") togglePreviewPanelStable();
      }, view),
    [embedded, togglePreviewPanelStable, layoutPaneOwnsThreadRef, view],
  );

  const toggleSidePane = () => {
    if (!activeThreadRef) return;
    if (view === window) return toggleThreadSidePane(activeThreadRef, openSidePaneDefaultStable);
    const store = useRightPanelStore.getState();
    if (
      withoutConversationSurfaces(selectThreadRightPanelState(store.byThreadKey, activeThreadRef))
        .isOpen
    )
      return closePreviewPanel();
    store.toggleVisibility(activeThreadRef, true);
    dockFloatingPreviewInPanel(activeThreadRef);
    focusActivePanelTerminal(activeThreadRef);
  };
  const shortcuts = {
    "rightPanel.toggle": () => toggleSidePane(),
    "threadPanel.toggle": () => toggleThreadPanel(),
    "diff.toggle": () => onToggleDiff(),
    "pullRequests.toggle": () => onTogglePullRequests(),
  } satisfies ChatShortcutCommands;

  return {
    shortcuts,
    toggleSidePane,
    duplicateBrowserSurfaceStable,
    onOpenToolDiffStable,
    openChangesFromThreadPanelStable,
    toggleThreadPanelStable,
  };
}
