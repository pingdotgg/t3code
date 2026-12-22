import { AuthPreviewOperateScope, type EnvironmentId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { msg, mSource, type M } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";

import { isPreviewAvailableFor } from "../browser/previewRuntime";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { useComposerDraftStore } from "../composerDraftStore";
import { dispatchPreviewAction, type PreviewAction } from "../components/preview/previewActionBus";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import {
  readSidebarPreferences,
  resolveActiveExcludedEnvironmentIds,
  resolveSidebarEnvironmentId,
} from "../components/sidebar/sidebarPreferences";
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
import { createScratchProjectActions } from "../hooks/useScratchProject";
import { getClientSettings } from "../hooks/useSettings";
import { resolveThreadActionProjectRef, startNewThreadFromContext } from "../lib/chatThreadActions";
import { readNewThreadProjectRef } from "../lib/newThreadProject";
import { filterNonBotProjects, isBotThread } from "../lib/bot";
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
import { readProjects, readThreadShell, readThreadShells } from "../state/entities";
import { defaultProjectFallbackReadyAtom } from "../state/projects";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentServerConfigsAtom } from "../state/server";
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
    const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    const rawActiveThread = target?.kind === "server" ? readThreadShell(target.threadRef) : null;
    const activeThread =
      rawActiveThread && !isBotThread(rawActiveThread, serverConfigs) ? rawActiveThread : null;
    const activeDraftThread = target
      ? target.kind === "server"
        ? drafts.getDraftThread(target.threadRef)
        : drafts.getDraftSession(target.draftId)
      : null;
    const candidateProjects = filterNonBotProjects(
      readProjects(),
      readThreadShells(),
      serverConfigs,
    );
    return {
      activeDraftThread,
      activeThread: activeThread ?? undefined,
      defaultProjectRef: resolveDefaultProjectRef(
        candidateProjects,
        useUiStateStore.getState().projectOrder,
        lastUsedProjectKey,
        appAtomRegistry.get(defaultProjectFallbackReadyAtom(lastUsedProjectKey)),
        selectProjectGroupingSettings(getClientSettings()),
      ),
      handleNewThread,
    };
  };
  // Grouped like the sidebar, so the shortcut and the New thread button agree.
  const readProjectGroups = (
    environmentId: EnvironmentId | null = null,
    excludedEnvironmentIds?: ReadonlySet<EnvironmentId>,
  ) => {
    const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    const candidateProjects = filterNonBotProjects(
      readProjects(),
      readThreadShells(),
      serverConfigs,
    );
    return buildSidebarProjectSnapshots({
      projects: candidateProjects.filter(
        (project) =>
          (environmentId === null || project.environmentId === environmentId) &&
          !excludedEnvironmentIds?.has(project.environmentId),
      ),
      excludedEnvironmentIds,
      groupScratchProjects: true,
      settings: selectProjectGroupingSettings(getClientSettings()),
      primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
      resolveEnvironmentLabel: () => null,
    });
  };
  const readActiveEnvironmentSelection = () => {
    const liveEnvironments = appAtomRegistry.get(environmentSummaries.identitiesAtom);
    const environmentId = resolveSidebarEnvironmentId(
      readSidebarPreferences().environmentId,
      liveEnvironments,
    );
    const excludedEnvironmentIds =
      environmentId === null
        ? resolveActiveExcludedEnvironmentIds(
            useUiStateStore.getState().sidebarExcludedEnvironmentIds,
            liveEnvironments.map((environment) => environment.environmentId),
          )
        : new Set<EnvironmentId>();
    const remainingEnvironmentIds =
      environmentId === null && excludedEnvironmentIds.size > 0
        ? liveEnvironments
            .filter((environment) => !excludedEnvironmentIds.has(environment.environmentId))
            .map((environment) => environment.environmentId)
        : null;
    const singleEnvironmentId =
      environmentId ?? (remainingEnvironmentIds?.length === 1 ? remainingEnvironmentIds[0]! : null);
    return { environmentId, excludedEnvironmentIds, singleEnvironmentId };
  };
  const openNewThreadPicker = (
    singleEnvironmentId: EnvironmentId | null,
    excludedEnvironmentIds: ReadonlySet<EnvironmentId>,
  ) =>
    openCommandPalette(
      singleEnvironmentId !== null
        ? { open: "new-thread-in", environmentId: singleEnvironmentId }
        : excludedEnvironmentIds.size > 0
          ? { open: "new-thread-in", excludedEnvironmentIds: [...excludedEnvironmentIds] }
          : { open: "new-thread-in" },
    );
  const canOperatePreview = (environmentId: EnvironmentId) =>
    readEnvironmentScope(environmentId, AuthPreviewOperateScope);

  const claim = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };

  const startNewInEnvironment = (environmentId: EnvironmentId, shiftKey: boolean) => {
    const settings = getClientSettings();
    const groups = pickableProjectGroups(readProjectGroups(environmentId));
    const keys = resolveSidebarProjectScopeKeys({
      groups,
      keys: useUiStateStore.getState().sidebarProjectScopeKeys,
      settings: selectProjectGroupingSettings(settings),
    });
    const projectRef = resolveScopedNewThreadProjectRef({
      shiftKey,
      environmentId,
      scopedProjectGroups: settings.boringSidebarEnabled
        ? []
        : groups.filter((group) => keys.includes(group.projectKey)),
      viewed: resolveThreadActionProjectRef(readThreadContext()),
    });
    if (projectRef) void handleNewThread(projectRef);
    else openCommandPalette({ open: "new-thread-in", environmentId });
  };

  const startNewLocal: CommandHandler = (event) => {
    claim(event);
    const { excludedEnvironmentIds, singleEnvironmentId } = readActiveEnvironmentSelection();
    if (singleEnvironmentId !== null) {
      startNewInEnvironment(singleEnvironmentId, true);
      return;
    }
    const context = readThreadContext();
    const visibleContext =
      excludedEnvironmentIds.size === 0
        ? context
        : {
            ...context,
            activeThread:
              context.activeThread &&
              !excludedEnvironmentIds.has(context.activeThread.environmentId)
                ? context.activeThread
                : undefined,
            activeDraftThread:
              context.activeDraftThread &&
              !excludedEnvironmentIds.has(context.activeDraftThread.environmentId)
                ? context.activeDraftThread
                : null,
            defaultProjectRef:
              context.defaultProjectRef &&
              !excludedEnvironmentIds.has(context.defaultProjectRef.environmentId)
                ? context.defaultProjectRef
                : null,
          };
    // With no current or open project, such as when every project is archived, pick one.
    void startNewThreadFromContext(visibleContext).then((started) => {
      if (!started) openNewThreadPicker(null, excludedEnvironmentIds);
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
        const { activeThread, activeDraftThread } = readThreadContext();
        const { excludedEnvironmentIds, singleEnvironmentId } = readActiveEnvironmentSelection();
        const activeEnvironmentId =
          activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null;
        const environmentId =
          singleEnvironmentId ??
          scratch.scratchEnvironmentId(activeEnvironmentId, excludedEnvironmentIds);
        if (environmentId === null || scratch.scratchWorkspaceRootFor(environmentId) === null)
          return;
        claim(event);
        void scratch.startScratchThread(environmentId);
      },
      "chat.new": (event) => {
        const { environmentId, excludedEnvironmentIds, singleEnvironmentId } =
          readActiveEnvironmentSelection();
        if (environmentId !== null) {
          claim(event);
          startNewInEnvironment(environmentId, false);
          return;
        }
        const { sidebarProjectScopeKeys } = useUiStateStore.getState();
        const groups = readProjectGroups(null, excludedEnvironmentIds);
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
          void handleNewThread(
            environmentId === null ? readNewThreadProjectRef(scopedProjectRef) : scopedProjectRef,
          );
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
          openNewThreadPicker(singleEnvironmentId, excludedEnvironmentIds);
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
}
