import { AuthPreviewOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { dispatchPairForThread } from "@t3tools/client-runtime/state/dispatch-pair";
import type { AnyRouter } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { isPreviewAvailableFor } from "../browser/previewRuntime";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { useComposerDraftStore } from "../composerDraftStore";
import { dispatchPairAtoms } from "../components/chat/pair/pairState";
import { nextSeatThreadId } from "../components/chat/pair/pairView.logic";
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
import { createScratchProjectActions } from "../hooks/useScratchProject";
import { getClientSettings } from "../hooks/useSettings";
import { startNewThreadFromContext } from "../lib/chatThreadActions";
import {
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { isRightPanelOpen, selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
<<<<<<< HEAD
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { readProjects, readThreadShell, readThreadShells } from "../state/entities";
||||||| 163c174803
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { readProjects, readThreadShell } from "../state/entities";
=======
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScopeKeys,
} from "../sidebarProjectGrouping";
import { readProjects, readThreadShell } from "../state/entities";
>>>>>>> 48308f146c
import { defaultProjectFallbackReadyAtom } from "../state/projects";
import { environmentPresentations } from "../state/presentation";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { readEnvironmentScope } from "../state/session";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { type CommandHandler, registerCommands } from "./dispatcher";
import {
  isThreadWaiting,
  nextWaitingThread,
  orderJumpCandidates,
  threadShellKey,
} from "./waitingThreads";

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

  const jumpToNextWaiting: CommandHandler = (event) => {
    claim(event);
    const localLastVisitedAtById = useUiStateStore.getState().threadLastVisitedAtById;
    const isWaiting = (thread: EnvironmentThreadShell) =>
      isThreadWaiting(thread, {
        localLastVisitedAt: localLastVisitedAtById[threadShellKey(thread)],
      });
    const currentRef = readRouteThreadRef();
    const currentKey = currentRef ? scopedThreadKey(currentRef) : null;
    const ordered = orderJumpCandidates(readThreadShells());
    const next = nextWaitingThread(ordered, isWaiting, currentKey);
    if (next) {
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(next.environmentId, next.id)),
      });
      return;
    }
    const currentIsWaiting = ordered.some(
      (thread) => threadShellKey(thread) === currentKey && isWaiting(thread),
    );
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: currentIsWaiting ? m(msg("No other chat waiting")) : m(msg("No chat waiting")),
      }),
    );
  };

  // Outside a pair the key passes through, so a custom binding on the same chord still works.
  const cycleSeat =
    (direction: 1 | -1): CommandHandler =>
    (event) => {
      const threadRef = readRouteThreadRef();
      if (!threadRef) return false;
      const snapshot = appAtomRegistry.get(
        dispatchPairAtoms.snapshot({ environmentId: threadRef.environmentId, input: {} }),
      );
      if (!AsyncResult.isSuccess(snapshot)) return false;
      const found = dispatchPairForThread(snapshot.value, threadRef.threadId);
      const nextThreadId =
        found === null ? null : nextSeatThreadId(found.pair, threadRef.threadId, direction);
      if (nextThreadId === null) return false;
      claim(event);
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(threadRef.environmentId, nextThreadId)),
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
        const environmentId = scratch.scratchEnvironmentId(
          activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null,
        );
        if (environmentId === null) return;
        claim(event);
        void scratch.startScratchThread(environmentId);
      },
      "thread.nextWaiting": jumpToNextWaiting,
      "seat.previous": cycleSeat(-1),
      "seat.next": cycleSeat(1),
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
        const threadRef = readRouteThreadRef();
        if (!threadRef || (!canOperatePreview(threadRef.environmentId) && !readPreviewOpen())) {
          return;
        }
        if (!isPreviewAvailableFor(threadRef.environmentId)) {
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: m(msg("Preview is desktop-only")),
              description: m(msg("Open RuCode in the desktop app to use the in-app preview.")),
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
