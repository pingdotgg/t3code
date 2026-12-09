import { AuthPreviewOperateScope, type EnvironmentId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { isPreviewAvailableFor } from "../browser/previewRuntime";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { useComposerDraftStore } from "../composerDraftStore";
import { dispatchPreviewAction, type PreviewAction } from "../components/preview/previewActionBus";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import {
  resolveScopedNewThreadProjectRef,
  shouldCreateNewThreadInCurrentProject,
} from "../components/Sidebar.logic";
import { isBrowserSurfaceFocused, isPanelFindAvailable } from "../lib/previewFocus";
import {
  createNewThreadHandler,
  readLastUsedProjectKey,
  resolveDefaultProjectRef,
} from "../hooks/useHandleNewThread";
import { createScratchProjectActions } from "../hooks/useScratchProject";
import { getClientSettings } from "../hooks/useSettings";
import { startNewThreadFromContext } from "../lib/chatThreadActions";
import {
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { isRightPanelOpen, selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScopeKeys,
} from "../sidebarProjectGrouping";
import { readProjects, readThreadShell } from "../state/entities";
import { defaultProjectFallbackReadyAtom } from "../state/projects";
import { environmentPresentations } from "../state/presentation";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { readEnvironmentScope } from "../state/session";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { type CommandHandler, registerCommands } from "./dispatcher";

import {
  closeLayoutTabByUser,
  closeLayoutTabsByUser,
  focusAdjacentLayoutTab,
  openLayoutNewTab,
  toggleFocusedLayoutFill,
  toggleFocusedSidePaneFill,
} from "../layout/layoutActions";
import { readSelectedLayoutTabIds } from "../layout/paneTabSelection";
import { useLayoutStore } from "../layout/layoutStore";
import { selectFocusedPane, selectFocusedTab } from "../layout/layoutModel";
import { isModalDialogOpen } from "../lib/modalDialog";

const CHAT_ROUTE_ID = "/_chat";

/**
 * New-thread and preview commands, live while a chat route is showing and no
 * modal page (Settings, Usage) covers it. Everything is read at event time, so
 * the scope is registered once instead of re-registering on every store change.
 */
export function installChatRouteCommands(router: AnyRouter): () => void {
  const handleNewThread = createNewThreadHandler(router);
  const scratch = createScratchProjectActions({
    environments: () =>
      [...appAtomRegistry.get(environmentPresentations.presentationsAtom)].map(
        ([environmentId, presentation]) => ({ ...presentation, environmentId }),
      ),
    primaryEnvironmentId: () => appAtomRegistry.get(primaryEnvironmentIdAtom),
    registry: appAtomRegistry,
    handleNewThread,
  });

  const readRouteTarget = () => resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const readRouteThreadRef = () => {
    const target = readRouteTarget();
    return target?.kind === "server" ? target.threadRef : null;
  };
  const readRouteEnvironmentId = () => {
    const target = readRouteTarget();
    if (!target) return null;
    return target.kind === "server"
      ? target.threadRef.environmentId
      : (useComposerDraftStore.getState().getDraftSession(target.draftId)?.environmentId ?? null);
  };
  const readPreviewOpen = () => {
    const threadRef = readRouteThreadRef();
    // Store-only on purpose: the URL-aware arbitration lives in ChatView's
    // preview toggle, which the action bus reaches.
    return threadRef
      ? selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef) === "preview"
      : false;
  };
  const readThreadContext = () => {
    const lastUsedProjectKey = readLastUsedProjectKey();
    const focused = selectFocusedTab(useLayoutStore.getState().layout)?.content;
    const target =
      focused?.kind === "chat"
        ? focused.target
        : focused?.kind === "launcher"
          ? focused.context
          : focused?.kind === "surface"
            ? { kind: "server" as const, threadRef: focused.threadRef }
            : readRouteTarget();
    const drafts = useComposerDraftStore.getState();
    const activeThread = target?.kind === "server" ? readThreadShell(target.threadRef) : null;
    const activeDraftThread = target
      ? target.kind === "server"
        ? drafts.getDraftThread(target.threadRef)
        : drafts.getDraftSession(target.draftId)
      : null;
    return {
      activeDraftThread,
      activeThread: activeThread ?? undefined,
      environmentId:
        target?.kind === "server"
          ? target.threadRef.environmentId
          : (activeDraftThread?.environmentId ?? null),
      defaultProjectRef: resolveDefaultProjectRef(
        readProjects(),
        useUiStateStore.getState().projectOrder,
        lastUsedProjectKey,
        appAtomRegistry.get(defaultProjectFallbackReadyAtom(lastUsedProjectKey)),
        selectProjectGroupingSettings(getClientSettings()),
      ),
      handleNewThread,
    };
  };
  // Grouped like the sidebar, so the shortcut and the New thread button agree.
  const readProjectGroups = () =>
    buildSidebarProjectSnapshots({
      projects: readProjects(),
      groupScratchProjects: true,
      settings: selectProjectGroupingSettings(getClientSettings()),
      primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
      resolveEnvironmentLabel: () => null,
    });
  const canOperatePreview = (environmentId: EnvironmentId) =>
    readEnvironmentScope(environmentId, AuthPreviewOperateScope);

  const claim = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };

  const startNewLocal: CommandHandler = (event) => {
    claim(event);
    // With no current or open project, such as when every project is archived, pick one.
    void startNewThreadFromContext(readThreadContext()).then((started) => {
      if (!started) openCommandPalette({ open: "new-thread-in" });
    });
  };

  const previewCommand =
    (action: PreviewAction): CommandHandler =>
    (event) => {
      if (!isBrowserSurfaceFocused()) return false;
      claim(event);
      const environmentId = readRouteEnvironmentId();
      if (environmentId && canOperatePreview(environmentId)) dispatchPreviewAction(action);
    };

  const layoutShowing = () =>
    readRouteTarget() !== null ||
    router.state.location.pathname === "/pull-requests" ||
    router.state.location.pathname === "/issues" ||
    router.state.location.pathname === "/workflows" ||
    (router.state.location.pathname === "/" && readProjects().length > 0);
  const layoutCommand =
    (action: () => void, allowRepeat = false): CommandHandler =>
    (event) => {
      if (!layoutShowing()) return false;
      claim(event);
      if (!event.repeat || allowRepeat) action();
    };
  const unregisterCommands = registerCommands(
    {
      "chat.newLocal": startNewLocal,
      "tab.new": layoutCommand(() => openLayoutNewTab()),
      "tab.next": layoutCommand(() => focusAdjacentLayoutTab(1), true),
      "tab.previous": layoutCommand(() => focusAdjacentLayoutTab(-1), true),
      "layout.splitRight": layoutCommand(() => openLayoutNewTab("new-column")),
      "layout.splitDown": layoutCommand(() => openLayoutNewTab("split-down")),
      "layout.fill": layoutCommand(toggleFocusedLayoutFill),
      "rightPanel.toggleMaximized": (event) => {
        if (!layoutShowing() || (!event.repeat && !toggleFocusedSidePaneFill())) return false;
        claim(event);
      },
      "tab.close": (event) => {
        if (router.state.location.search.pane !== 1 || event.repeat) return false;
        const layout = useLayoutStore.getState().layout;
        const focusedPane = selectFocusedPane(layout);
        const selected = focusedPane ? readSelectedLayoutTabIds(focusedPane.id) : [];
        if (selected.length >= 2) {
          claim(event);
          closeLayoutTabsByUser(selected);
          return;
        }
        const focused = selectFocusedTab(layout);
        if (!focused) return false;
        claim(event);
        closeLayoutTabByUser(focused.id);
      },
      "chat.newWithoutProject": (event) => {
        const context = readThreadContext();
        const environmentId = scratch.scratchEnvironmentId(context.environmentId);
        if (environmentId === null) {
          const reason = scratch.scratchUnavailableReason(
            context.environmentId ?? appAtomRegistry.get(primaryEnvironmentIdAtom),
          );
          if (reason === null) return;
          claim(event);
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: m(msg("Can't start a thread without a project")),
              description: reason,
            }),
          );
          return;
        }
        claim(event);
        void scratch.startScratchThread(environmentId);
      },
      // Like main: several open projects ask which one. The thread then replaces the
      // focused tab; cmd+T is the shortcut that adds a tab.
      "chat.new": (event) => {
        const groups = readProjectGroups();
        const settings = getClientSettings();
        const scopeKeys = resolveSidebarProjectScopeKeys({
          groups,
          keys: useUiStateStore.getState().sidebarProjectScopeKeys,
          settings: selectProjectGroupingSettings(settings),
        });
        const { activeThread, activeDraftThread } = readThreadContext();
        const scopedProjectRef = resolveScopedNewThreadProjectRef({
          shiftKey: false,
          // The folder sidebar's header button always opens the picker.
          scopedProjectGroups: settings.boringSidebarEnabled
            ? []
            : pickableProjectGroups(groups).filter((group) => scopeKeys.includes(group.projectKey)),
          viewed: activeThread ?? activeDraftThread,
        });
        if (scopedProjectRef) {
          claim(event);
          void handleNewThread(scopedProjectRef);
          return;
        }
        if (
          !shouldCreateNewThreadInCurrentProject(
            false,
            groups.filter((group) => !group.archived).length,
            groups.length,
          )
        ) {
          claim(event);
          openCommandPalette({ open: "new-thread-in" });
          return;
        }
        startNewLocal(event);
      },
      "preview.toggle": (event) => {
        claim(event);
        if (event.repeat) return;
        const threadRef = readRouteThreadRef();
        if (!threadRef || (!canOperatePreview(threadRef.environmentId) && !readPreviewOpen())) {
          return;
        }
        if (!isPreviewAvailableFor(threadRef.environmentId)) {
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: m(msg("Preview is desktop-only")),
              description: m(msg("Open T3 Code in the desktop app to use the in-app preview.")),
            }),
          );
          return;
        }
        dispatchPreviewAction("toggle-panel");
      },
      "preview.refresh": previewCommand("refresh"),
      "preview.focusUrl": previewCommand("focus-url"),
      "preview.zoomIn": previewCommand("zoom-in"),
      "preview.zoomOut": previewCommand("zoom-out"),
      "preview.resetZoom": previewCommand("reset-zoom"),
      "preview.find": (event) => {
        if (!isPanelFindAvailable()) return false;
        const environmentId = readRouteEnvironmentId();
        if (!environmentId || !canOperatePreview(environmentId)) return false;
        claim(event);
        dispatchPreviewAction("find");
      },
    },
    {
      when: () =>
        router.state.matches.some((match) => match.routeId === CHAT_ROUTE_ID) &&
        !router.state.matches.some((match) => isAppModalPage(match.pathname)) &&
        !isCommandPaletteOpen() &&
        !isModalDialogOpen(),
      context: () => {
        const threadRef = readRouteThreadRef();
        return {
          terminalOpen: threadRef
            ? selectThreadTerminalUiState(
                useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
                threadRef,
              ).terminalOpen
            : false,
          rightPanelOpen: isRightPanelOpen(threadRef),
          previewOpen: readPreviewOpen(),
          draftThreadRoute: readRouteTarget()?.kind === "draft",
        };
      },
      onKeyDown: (event) => {
        if (event.key !== "Escape") return false;
        const selection = useThreadSelectionStore.getState();
        if (selection.selectedThreadKeys.size === 0) return false;
        event.preventDefault();
        selection.clearSelection();
      },
    },
  );
  return unregisterCommands;
}
