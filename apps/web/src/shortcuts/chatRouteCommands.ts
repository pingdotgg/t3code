import { AuthOrchestrationOperateScope, AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { AnyRouter } from "@tanstack/react-router";
import { msg, mSource, type M } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { isPreviewAvailableFor } from "../browser/previewRuntime";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { useComposerDraftStore } from "../composerDraftStore";
import { dispatchPreviewAction, type PreviewAction } from "../components/preview/previewActionBus";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { isBrowserSurfaceFocused, isPanelFindAvailable } from "../lib/previewFocus";
import {
  resolveScopedNewThreadProjectRef,
  shouldCreateNewThreadInCurrentProject,
} from "../components/Sidebar.logic";
import {
  createNewThreadHandler,
  readLastUsedProjectKey,
  resolveDefaultProjectRef,
} from "../hooks/useHandleNewThread";
import { resolveSecondaryThreadEnvironment } from "@t3tools/client-runtime/operations/projects";
import { createScratchProjectActions } from "../hooks/useScratchProject";
import { getClientSettings } from "../hooks/useSettings";
import { startNewThreadFromContext } from "../lib/chatThreadActions";
import { readNewThreadProjectRef } from "../lib/newThreadProject";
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
import { readPagePanelRef } from "../state/pagePanel";
import { environmentPresentations } from "../state/presentation";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { readEnvironmentScope } from "../state/session";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { type CommandHandler, registerCommands } from "./dispatcher";

const CHAT_ROUTE_ID = "/_chat";

/**
 * New-thread and preview commands, live while a chat route is showing and no
 * modal page (Settings, Usage) covers it. Everything is read at event time, so
 * the scope is registered once instead of re-registering on every store change.
 */
export function installChatRouteCommands(router: AnyRouter, m: M = mSource): () => void {
  const handleNewThread = createNewThreadHandler(router);
  const readEnvironments = () =>
    [...appAtomRegistry.get(environmentPresentations.presentationsAtom)].map(
      ([environmentId, presentation]) => ({ ...presentation, environmentId }),
    );
  const scratch = createScratchProjectActions({
    environments: readEnvironments,
    primaryEnvironmentId: () => appAtomRegistry.get(primaryEnvironmentIdAtom),
    registry: appAtomRegistry,
    handleNewThread,
    currentPage: () => router.state.location.pathname,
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
      handleNewThread: (ref: ScopedProjectRef) => handleNewThread(readNewThreadProjectRef(ref)),
    };
  };
  // Grouped like the sidebar, so the shortcut and the New thread button agree.
  const readProjectGroups = (excludedEnvironmentIds: ReadonlySet<EnvironmentId>) =>
    buildSidebarProjectSnapshots(
      {
        projects: readProjects(),
        excludedEnvironmentIds,
        groupScratchProjects: true,
        settings: selectProjectGroupingSettings(getClientSettings()),
        primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
        resolveEnvironmentLabel: () => null,
      },
      m,
    );
  const canOperatePreview = (environmentId: EnvironmentId) =>
    readEnvironmentScope(environmentId, AuthPreviewOperateScope);

  const readScratchEnvironmentId = () => {
    const { activeThread, activeDraftThread } = readThreadContext();
    return scratch.scratchEnvironmentId(
      activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null,
    );
  };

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

  return registerCommands(
    {
      "chat.newLocal": startNewLocal,
      "chat.newWithoutProject": (event) => {
        const environmentId = readScratchEnvironmentId();
        if (environmentId === null) return;
        claim(event);
        void scratch.startScratchThread(environmentId);
      },
      "chat.newWithoutProjectSecondary": (event) => {
        const environments = readEnvironments();
        const { environmentId, missed } = resolveSecondaryThreadEnvironment({
          environments,
          chosenEnvironmentId: getClientSettings().secondaryThreadEnvironmentId,
          usualEnvironmentId: readScratchEnvironmentId(),
          isReady: ({ environmentId }) =>
            scratch.scratchWorkspaceRootFor(environmentId) !== null &&
            readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
        });
        if (environmentId === null && missed === null) return;
        claim(event);
        const notifyMissed = (description?: string) => {
          if (!missed) return;
          toastManager.add({
            type: "info",
            title: m(msg`${{ machine: missed.entry.target.label }} is not available`),
            description,
          });
        };
        const target = environments.find((entry) => entry.environmentId === environmentId);
        if (!target) {
          notifyMissed();
          return;
        }
        void scratch.startScratchThread(target.environmentId, { secondaryModel: true }, () =>
          notifyMissed(
            m(msg`Your thread opened on ${{ machine: target.entry.target.label }} instead.`),
          ),
        );
      },
      "chat.new": (event) => {
        const { sidebarExcludedEnvironmentIds, sidebarProjectScopeKeys } =
          useUiStateStore.getState();
        const excludedEnvironmentIds = new Set(sidebarExcludedEnvironmentIds);
        const groups = readProjectGroups(excludedEnvironmentIds);
        const settings = getClientSettings();
        const scopeKeys = resolveSidebarProjectScopeKeys({
          groups,
          keys: sidebarProjectScopeKeys,
          settings: selectProjectGroupingSettings(settings),
        });
        const { activeThread, activeDraftThread } = readThreadContext();
        const visibleGroups = pickableProjectGroups(groups);
        const hasEnvironmentFilter = excludedEnvironmentIds.size > 0;
        const scopedProjectRef = resolveScopedNewThreadProjectRef({
          shiftKey: false,
          scopedProjectGroups:
            hasEnvironmentFilter && visibleGroups.length === 1
              ? visibleGroups
              : settings.boringSidebarEnabled
                ? []
                : visibleGroups.filter((group) => scopeKeys.includes(group.projectKey)),
          viewed: activeThread ?? activeDraftThread,
        });
        if (scopedProjectRef) {
          claim(event);
          void handleNewThread(readNewThreadProjectRef(scopedProjectRef));
          return;
        }
        if (
          !shouldCreateNewThreadInCurrentProject(
            hasEnvironmentFilter,
            visibleGroups.length,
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
          rightPanelOpen: isRightPanelOpen(
            threadRef ?? readPagePanelRef(router.state.location.pathname),
          ),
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
}
