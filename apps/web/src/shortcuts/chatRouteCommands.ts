import {
  AuthPreviewOperateScope,
  NEW_THREAD_IN_PROJECT_KEYBINDING_COMMANDS,
  type EnvironmentId,
  type NewThreadProjectSlot,
} from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { toggleMyShortcuts } from "~/components/MyShortcutsDialog";
import { m } from "~/i18n/messages";
import { isPreviewAvailableFor } from "../browser/previewRuntime";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { useComposerDraftStore } from "../composerDraftStore";
import { dispatchPreviewAction, type PreviewAction } from "../components/preview/previewActionBus";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { isBrowserSurfaceFocused, isPanelFindAvailable } from "../lib/previewFocus";
import {
  newThreadScopeProject,
  resolveScopedNewThreadProjectRef,
  shouldCreateNewThreadInCurrentProject,
} from "../components/Sidebar.logic";
import {
  createNewThreadHandler,
  readLastUsedProjectKey,
  resolveDefaultProjectRef,
} from "../hooks/useHandleNewThread";
import { createScratchProjectActions } from "../hooks/useScratchProject";
import { getClientSettings } from "../hooks/useSettings";
import { startNewThreadFromContext } from "../lib/chatThreadActions";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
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
import { primaryServerSettingsAtom } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { toggleTileWall } from "../tileWallStore";
import { useUiStateStore } from "../uiStateStore";
import { type CommandHandler, registerCommands } from "./dispatcher";

const CHAT_ROUTE_ID = "/_chat";

/**
 * Starts a thread in the project a slot holds. Slots hold primary-environment project ids,
 * like the keybindings; the touch layout's two-finger swipes use slots 1 and 2.
 */
export function startThreadInProjectSlot(
  projectSlot: NewThreadProjectSlot,
  handleNewThread: (projectRef: ReturnType<typeof scopeProjectRef>) => Promise<unknown>,
): void {
  const projectId =
    appAtomRegistry.get(primaryServerSettingsAtom).newThreadProjectSlots[projectSlot] ?? null;
  const primaryEnvironmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const project =
    projectId === null || primaryEnvironmentId === null
      ? undefined
      : readProjects().find(
          (candidate) =>
            candidate.environmentId === primaryEnvironmentId && candidate.id === projectId,
        );
  if (!project) {
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: `Project slot ${projectSlot} is empty`,
        description: "Pick its project in Settings → Keybindings.",
      }),
    );
    return;
  }
  void handleNewThread(scopeProjectRef(project.environmentId, project.id));
}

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
    const target = readRouteTarget();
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
      claim(event);
      const environmentId = readRouteEnvironmentId();
      if (environmentId && canOperatePreview(environmentId)) dispatchPreviewAction(action);
    };
  // Unclaimed, zoom keys reach the desktop menu accelerators or the browser's own zoom.
  const zoomCommand =
    (action: PreviewAction): CommandHandler =>
    (event) => {
      if (!isBrowserSurfaceFocused()) return false;
      previewCommand(action)(event);
    };

  const projectSlotCommands = Object.fromEntries(
    NEW_THREAD_IN_PROJECT_KEYBINDING_COMMANDS.map((command): [string, CommandHandler] => [
      command,
      (event) => {
        claim(event);
        if (event.repeat) return;
        startThreadInProjectSlot(
          command.slice("chat.newInProject.".length) as NewThreadProjectSlot,
          handleNewThread,
        );
      },
    ]),
  );

  return registerCommands(
    {
      ...projectSlotCommands,
      "view.tiles.toggle": (event) => {
        claim(event);
        if (!event.repeat) toggleTileWall();
      },
      "shortcuts.showMine": (event) => {
        claim(event);
        if (!event.repeat) toggleMyShortcuts();
      },
      "chat.newLocal": startNewLocal,
      "chat.newWithoutProject": (event) => {
        const { activeThread, activeDraftThread } = readThreadContext();
        const environmentId = scratch.scratchEnvironmentId(
          activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null,
        );
        if (environmentId === null) return;
        claim(event);
        void scratch.startScratchThread(environmentId);
      },
      "chat.new": (event) => {
        const groups = readProjectGroups();
        const scopeProject = newThreadScopeProject(
          groups,
          resolveSidebarProjectScopeKeys({
            groups,
            keys: useUiStateStore.getState().sidebarProjectScopeKeys,
            settings: selectProjectGroupingSettings(getClientSettings()),
          }),
        );
        if (scopeProject) {
          claim(event);
          // A grouped project keeps the viewed thread's machine, as the sidebar's New does.
          const { activeThread, activeDraftThread } = readThreadContext();
          void handleNewThread(
            resolveScopedNewThreadProjectRef({
              shiftKey: false,
              scopedProjectGroups: [scopeProject],
              viewed: activeThread ?? activeDraftThread,
            }) ?? scopeProjectRef(scopeProject.environmentId, scopeProject.id),
          );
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
      "preview.zoomIn": zoomCommand("zoom-in"),
      "preview.zoomOut": zoomCommand("zoom-out"),
      "preview.resetZoom": zoomCommand("reset-zoom"),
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
        !isCommandPaletteOpen(),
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
}
