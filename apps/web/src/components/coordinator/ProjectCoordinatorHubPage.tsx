import { useCreateCoordinator, useCreatingCoordinator } from "./useCreateCoordinator";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type OrchestrationV2DelegatedFrom,
  type ProjectLibraryItem,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { Link, useMatches, useNavigate, useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  BotIcon,
  ChartNoAxesColumnIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  FileDiffIcon,
  GitBranchIcon,
  PanelBottomIcon,
  PanelRightOpenIcon,
  PlusIcon,
  SettingsIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TerminalSquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";

import { useComposerDraftModelState } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { draftModelSelectionApplies, threadHasStarted } from "~/lib/chatThreadActions";
import { observeResize } from "~/lib/observeResize";
import type { SideChatParentPanel } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { linkedThreadRouteParams } from "~/linkedThreadSurface";
import {
  deriveProviderEntriesByEnvironment,
  type ProviderInstanceEntry,
} from "~/providerInstances";
import {
  readThreadShell,
  useDescendantSubagentShells,
  useProjects,
  useQuietThreadProjection,
  useQuietThreadShells,
  useReopenedRemoteTasks,
  useServerConfigs,
} from "~/state/entities";
import { useEnvironmentProviders, useEnvironments } from "~/state/environments";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { orchestrationEnvironment, useWakeCheckPermittedEnvironments } from "~/state/orchestration";
import { useProjectContextSnapshot } from "~/state/projectContext";
import { usePanelAnimationSettings } from "~/panelAnimations";
import { useDiffPanelStore, type ToolCallDiffTarget } from "~/diffPanelStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentScope, useEnvironmentsWithScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import ChatView from "../ChatView";
import { preloadThreadTerminalDrawer } from "../PersistentThreadTerminals";
import { ProjectFavicon } from "../ProjectFavicon";
import { RelativeTime } from "../RelativeTime";
import { RightPanelSheet } from "../RightPanelSheet";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { BackgroundThreadContext, HiddenThreadContext } from "../chat/backgroundThread";
import { ChatTerminalDrawers } from "../chat/ChatTerminalDrawers";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import type { ChildPendingThreadSource } from "../chat/ChildThreadUserInputs";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { PopoverCreateHandle, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Toggle } from "../ui/toggle";
import {
  coordinatorAttachTitleUpdate,
  decodeProjectKeyParam,
  deriveProjectWorkerCards,
  groupWorkerCardsByColumn,
  isHardReadOnlyCoordinatorProvider,
  isThreadInProjectMembers,
  resolveCoordinatorLibraryFilePreviewTarget,
  resolveCoordinatorProviderCandidate,
  resolveDelegatedCoordinatorDestination,
  resolveProjectCoordinatorThread,
  selectAttachableCoordinatorRootThreads,
  stripCoordinatorTitlePrefix,
  type CoordinatorFilePreviewTarget,
  type CoordinatorWorkerCardModel,
  type RemoteCoordinatorDestination,
} from "./coordinatorHub.logic";
import {
  clampCoordinatorBoardWidth,
  DEFAULT_COORDINATOR_BOARD_WIDTH_PX,
  useCoordinatorHubStore,
} from "./coordinatorHubStore";
import { CoordinatorKanbanWall, type CoordinatorRightPaneMode } from "./CoordinatorKanbanWall";
import {
  clearCoordinatorDrillInHistoryState,
  coordinatorDrillInFallbackMode,
  coordinatorFileBaseName,
  coordinatorRightPaneModeKey,
  hasCoordinatorDrillIn,
  isCoordinatorDrillInMode,
  isSameCoordinatorRightPaneMode,
  nextCoordinatorRightPaneHistoryState,
  parseCoordinatorRightPaneMode,
  serializeCoordinatorRightPaneMode,
  shouldPushCoordinatorRightPaneMode,
  validateCoordinatorHubSearch,
} from "./coordinatorNavigation";
import { HubCloudEnvironment } from "../settings/ProjectCloudEnvSettings";
import { CoordinatorRolloverControls } from "./CoordinatorRolloverControls";
import { useCoordinatorTerminal } from "./useCoordinatorTerminal";

const HOOK_INSTALL_COMMAND =
  "powershell -NoProfile -ExecutionPolicy Bypass -File scripts/coordinator/install-antigravity-coordinator-hook.ps1";

function ProviderBadgeIcon(props: {
  readonly entry: ProviderInstanceEntry | undefined;
  readonly className?: string;
}) {
  if (!props.entry) {
    return (
      <BotIcon
        aria-hidden
        className={cn("size-3.5 shrink-0 text-muted-foreground", props.className)}
      />
    );
  }
  return (
    <ProviderInstanceIcon
      driverKind={props.entry.driverKind}
      displayName={props.entry.displayName}
      accentColor={props.entry.accentColor}
      acpRegistryAgentId={props.entry.acpRegistryAgentId}
      acpRegistryIconUrl={props.entry.acpRegistryIconUrl}
      size="compact"
      iconClassName={cn("size-3.5 shrink-0", props.className)}
      className="z-auto"
    />
  );
}

export function ProjectCoordinatorHubPage(props: {
  readonly projectKey: string;
  readonly background?: boolean;
}) {
  const background = props.background === true;
  const gt = useGT();
  const [usageHandle] = useState(PopoverCreateHandle);
  const navigate = useNavigate();
  const router = useRouter();
  const decodedProjectKey = decodeProjectKeyParam(props.projectKey);
  const projectGroups = useSidebarProjectGroups();
  const projectGroup =
    projectGroups.find(
      (candidate) =>
        candidate.projectKey === decodedProjectKey || candidate.projectKey === props.projectKey,
    ) ?? null;

  const allThreads = useQuietThreadShells();
  const allProjects = useProjects();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const serverConfigs = useServerConfigs();

  const coordinatorBindings = useCoordinatorHubStore((state) => state.coordinatorByProjectKey);
  const storedBinding = projectGroup
    ? (coordinatorBindings[projectGroup.projectKey] ?? null)
    : null;
  const preferredProviderInstanceId = useCoordinatorHubStore(
    (state) => state.preferredProviderInstanceId,
  );
  const mediaMd = useMediaQuery("md");
  const { durationMs: panelAnimationDurationMs } = usePanelAnimationSettings();
  const [insetElement, setInsetElement] = useState<HTMLElement | null>(null);
  const [insetWidth, setInsetWidth] = useState<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks SidebarInset width to dock or sheet-collapse the worker board without crushing the chat pane
  useEffect(() => {
    if (!insetElement) return;
    return observeResize(insetElement, () => {
      const nextWidth = Math.round(insetElement.getBoundingClientRect().width);
      if (nextWidth > 0) setInsetWidth(nextWidth);
    });
  }, [insetElement]);

  const boardFits = insetWidth !== null ? insetWidth >= 700 : mediaMd;
  const boardOpen = useCoordinatorHubStore((state) =>
    projectGroup ? (state.boardOpenByProjectKey[projectGroup.projectKey] ?? true) : true,
  );
  const currentProjectKey = projectGroup?.projectKey ?? null;
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetProjectKey, setSheetProjectKey] = useState<string | null>(currentProjectKey);
  if (sheetProjectKey !== currentProjectKey) {
    setSheetProjectKey(currentProjectKey);
    if (sheetOpen) setSheetOpen(false);
  }
  if (boardFits && sheetOpen) {
    setSheetOpen(false);
  }
  const boardDocked = boardOpen && boardFits;
  const [dockedPanelSlotElement, setDockedPanelSlotElement] = useState<HTMLDivElement | null>(null);
  const storedBoardScope = useCoordinatorHubStore((state) =>
    projectGroup ? (state.boardScopeByProjectKey[projectGroup.projectKey] ?? null) : null,
  );
  const boardWidthPx = useCoordinatorHubStore((state) => state.boardWidthPx);

  const routeSearch = useMatches({
    select: (matches) => {
      const match = matches.find(
        (candidate) => candidate.routeId === "/_chat/coordinator/$projectKey",
      );
      return match ? validateCoordinatorHubSearch(match.search as Record<string, unknown>) : null;
    },
  });
  const routeRightPaneMode = routeSearch ? parseCoordinatorRightPaneMode(routeSearch) : null;
  const [retainedRightPaneMode, setRetainedRightPaneMode] = useState<CoordinatorRightPaneMode>(
    () => routeRightPaneMode ?? { kind: "board" },
  );
  if (
    !background &&
    routeRightPaneMode !== null &&
    !isSameCoordinatorRightPaneMode(retainedRightPaneMode, routeRightPaneMode)
  ) {
    setRetainedRightPaneMode(routeRightPaneMode);
  }
  const rightPaneMode =
    background || routeRightPaneMode === null ? retainedRightPaneMode : routeRightPaneMode;

  const setRightPaneMode = (nextMode: CoordinatorRightPaneMode) => {
    if (background) return;
    setRetainedRightPaneMode(nextMode);
    const shouldPush = shouldPushCoordinatorRightPaneMode(rightPaneMode, nextMode);
    void navigate({
      to: "/coordinator/$projectKey",
      params: { projectKey: props.projectKey },
      search: serializeCoordinatorRightPaneMode(nextMode),
      state: shouldPush
        ? {
            coordinatorDrillIn: {
              projectKey: props.projectKey,
              modeKey: coordinatorRightPaneModeKey(nextMode),
            },
          }
        : (previousState) =>
            nextCoordinatorRightPaneHistoryState(previousState, {
              projectKey: props.projectKey,
              currentMode: rightPaneMode,
              nextMode,
            }),
      replace: !shouldPush,
    });
  };

  const handleBackFromDrillIn = () => {
    if (background || !isCoordinatorDrillInMode(rightPaneMode)) return;
    if (hasCoordinatorDrillIn(router.state.location.state, props.projectKey, rightPaneMode)) {
      router.history.back();
      return;
    }
    const fallbackMode = coordinatorDrillInFallbackMode(rightPaneMode);
    setRetainedRightPaneMode(fallbackMode);
    void navigate({
      to: "/coordinator/$projectKey",
      params: { projectKey: props.projectKey },
      search: serializeCoordinatorRightPaneMode(fallbackMode),
      state: clearCoordinatorDrillInHistoryState,
      replace: true,
    });
  };
  const creatingCoordinator = useCreatingCoordinator(projectGroup?.projectKey);
  const [attachingThreadKey, setAttachingThreadKey] = useState<string | null>(null);
  const [stoppingCardId, setStoppingCardId] = useState<string | null>(null);
  const [wakingCardIds, setWakingCardIds] = useState<ReadonlySet<string>>(() => new Set());
  const [setupChoice, setSetupChoice] = useState<{ projectKey: string; instanceId: string } | null>(
    null,
  );
  const [softBannerDismissedKey, setSoftBannerDismissedKey] = useState<string | null>(null);

  const { copyToClipboard, isCopied: isHookCommandCopied } = useCopyToClipboard({
    onCopy: () => {
      toastManager.add({
        type: "success",
        title: gt`Copied hook install command`,
      });
    },
  });

  const providerEntriesByEnvironment = deriveProviderEntriesByEnvironment(
    [...providersByEnvironment.entries()].map(([environmentId, providers]) => {
      const settings = serverConfigs.get(environmentId)?.settings;
      return settings === undefined
        ? ([environmentId, providers] as const)
        : ([environmentId, providers, settings] as const);
    }),
  );

  const memberKeys = new Set(
    (projectGroup?.memberProjects ?? []).map((member) => `${member.environmentId}:${member.id}`),
  );
  const projectThreads = allThreads.filter((thread) =>
    isThreadInProjectMembers(thread, memberKeys),
  );
  const allThreadShellByKey = new Map(
    allThreads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );

  const coordinatorThread = resolveProjectCoordinatorThread({
    projectThreads,
    storedBinding,
    providerEntriesByEnvironment,
  });
  const coordinatorRef = coordinatorThread
    ? scopeThreadRef(coordinatorThread.environmentId, coordinatorThread.id)
    : null;
  const auxiliaryPanelOpen = useRightPanelStore((state) =>
    coordinatorRef ? selectThreadRightPanelState(state.byThreadKey, coordinatorRef).isOpen : false,
  );
  const rightColumnDocked = boardFits && (boardOpen || auxiliaryPanelOpen);
  const openRightBoard = () => {
    if (coordinatorRef) {
      useRightPanelStore.getState().close(coordinatorRef);
    }
    if (boardFits) {
      if (projectGroup) {
        useCoordinatorHubStore.getState().setBoardOpen(projectGroup.projectKey, true);
      }
    } else {
      setSheetOpen(true);
    }
  };
  const coordinatorKey = coordinatorRef ? scopedThreadKey(coordinatorRef) : null;
  const coordinatorProjection = useQuietThreadProjection(coordinatorRef)?.projection ?? null;
  const descendantSubagents = useDescendantSubagentShells(coordinatorRef);
  const reopenedRemoteTaskIds = useReopenedRemoteTasks(coordinatorRef);

  const primaryProject = projectGroup?.memberProjects[0] ?? null;
  const targetEnvironmentId =
    coordinatorThread?.environmentId ?? primaryProject?.environmentId ?? null;
  const targetProjectId = coordinatorThread?.projectId ?? primaryProject?.id ?? null;
  const cloudMember = projectGroup?.memberProjects.find(
    (member) => member.id === targetProjectId && member.environmentId === targetEnvironmentId,
  );
  const projectContextQuery = useProjectContextSnapshot(
    targetEnvironmentId !== null && targetProjectId !== null
      ? { environmentId: targetEnvironmentId, projectId: targetProjectId }
      : null,
  );
  const canOperate = useEnvironmentScope(targetEnvironmentId, AuthOrchestrationOperateScope);
  const operableEnvironmentIds = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const wakeCheckEnvironmentIds = useWakeCheckPermittedEnvironments(environments);
  const ownEnvironmentsById = new Map(
    environments.map((env) => [
      env.environmentId,
      { label: env.label, connected: env.connection.phase === "connected" },
    ]),
  );
  const linkedEnvironmentLabels = useLinkedEnvironments(targetEnvironmentId);

  const creationEnvironmentId = primaryProject?.environmentId;
  const canCreate = useEnvironmentScope(
    creationEnvironmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const environmentProviders = creationEnvironmentId
    ? (providersByEnvironment.get(creationEnvironmentId) ?? [])
    : [];
  const environmentSettings =
    (creationEnvironmentId ? serverConfigs.get(creationEnvironmentId)?.settings : undefined) ??
    DEFAULT_SERVER_SETTINGS;
  const explicitInstanceId =
    setupChoice?.projectKey === props.projectKey ? setupChoice.instanceId : null;
  const providerCandidate = resolveCoordinatorProviderCandidate({
    providers: environmentProviders,
    settings: environmentSettings,
    projectId: primaryProject?.id ?? null,
    explicitInstanceId,
    preferredInstanceId: preferredProviderInstanceId,
  });

  const coordinatorDraftModel = useComposerDraftModelState(coordinatorRef);
  const effectiveCoordinatorInstanceId =
    coordinatorThread !== null
      ? draftModelSelectionApplies(coordinatorDraftModel, threadHasStarted(coordinatorThread)) &&
        coordinatorDraftModel.activeProvider !== null
        ? coordinatorDraftModel.activeProvider
        : coordinatorThread.modelSelection.instanceId
      : null;
  const activeCoordinatorProviderEntry =
    coordinatorThread !== null && effectiveCoordinatorInstanceId !== null
      ? providerEntriesByEnvironment
          .get(coordinatorThread.environmentId)
          ?.get(effectiveCoordinatorInstanceId)
      : undefined;
  const activeCoordinatorIsHardReadOnly = isHardReadOnlyCoordinatorProvider(
    activeCoordinatorProviderEntry,
  );

  const dispatchedCards = deriveProjectWorkerCards({
    scope: "coordinator",
    coordinatorThread,
    coordinatorProjection,
    descendantSubagents,
    projectThreads,
    allThreadShellByKey,
    hostEnvironmentId: targetEnvironmentId,
    ownEnvironmentsById,
    linkedEnvironmentLabels,
    reopenedRemoteTaskIds,
  });
  const workerModels = new Map<string, string | null>();
  for (const card of dispatchedCards) {
    if (
      card.providerInstanceId &&
      (!card.threadRef || card.threadRef.environmentId === targetEnvironmentId) &&
      (!workerModels.has(card.providerInstanceId) || card.active)
    ) {
      workerModels.set(card.providerInstanceId, card.modelSlug);
    }
  }
  const allProjectCards = deriveProjectWorkerCards({
    scope: "project",
    coordinatorThread,
    coordinatorProjection,
    descendantSubagents,
    projectThreads,
    allThreadShellByKey,
    hostEnvironmentId: targetEnvironmentId,
    ownEnvironmentsById,
    linkedEnvironmentLabels,
    reopenedRemoteTaskIds,
  });

  const effectiveBoardScope =
    storedBoardScope ?? (dispatchedCards.length > 0 ? "coordinator" : "project");
  const visibleCards = effectiveBoardScope === "coordinator" ? dispatchedCards : allProjectCards;
  const visibleGroups = groupWorkerCardsByColumn(visibleCards);

  const createCoordinator = useCreateCoordinator();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const interruptTurnCommand = useAtomCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const wakeCheckCommand = useAtomCommand(orchestrationEnvironment.wakeCheckThread, {
    reportFailure: false,
  });

  const selectableProjectRootThreads = selectAttachableCoordinatorRootThreads({
    projectThreads,
    providerEntriesByEnvironment,
    operableEnvironmentIds,
  });

  const openThreadInMainView = (threadRef: ScopedThreadRef) => {
    const viaEnvironmentId = coordinatorRef?.environmentId ?? targetEnvironmentId;
    if (viaEnvironmentId !== null && threadRef.environmentId !== viaEnvironmentId) {
      const own = ownEnvironmentsById.get(threadRef.environmentId);
      const openMode = resolveLinkedThreadOpen({
        environmentId: threadRef.environmentId,
        viaEnvironmentId,
        own,
        linked: linkedEnvironmentLabels.has(threadRef.environmentId),
      });
      if (openMode === "linked") {
        void navigate({
          to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
          params: linkedThreadRouteParams({
            viaEnvironmentId,
            environmentId: threadRef.environmentId,
            threadId: threadRef.threadId,
          }),
        });
        return;
      }
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  const resolveRemoteCoordinator = (input: {
    readonly workerRef: ScopedThreadRef;
    readonly delegatedFrom: OrchestrationV2DelegatedFrom | null;
    readonly fallbackLabel?: string | null;
  }): RemoteCoordinatorDestination | null => {
    const delegatedFrom = input.delegatedFrom;
    if (!delegatedFrom) return null;
    const parentShell =
      allThreadShellByKey.get(
        scopedThreadKey(scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId)),
      ) ?? null;
    return resolveDelegatedCoordinatorDestination({
      delegatedFrom,
      currentEnvironmentId: input.workerRef.environmentId,
      fallbackEnvironmentLabel: input.fallbackLabel,
      parentShell,
      ownEnvironmentsById,
      linkedEnvironmentLabels,
      projectGroups,
      bindings: coordinatorBindings,
    });
  };

  const handleJumpToRemoteCoordinator = (
    destination: RemoteCoordinatorDestination,
    viaEnvironmentId: EnvironmentId,
  ) => {
    const own = ownEnvironmentsById.get(destination.environmentId);
    const openMode = resolveLinkedThreadOpen({
      environmentId: destination.environmentId,
      viaEnvironmentId,
      own,
      linked: linkedEnvironmentLabels.has(destination.environmentId),
    });
    const destRef = scopeThreadRef(destination.environmentId, destination.threadId);
    if (openMode === "direct") {
      if (destination.hubProjectKey !== null && destination.isCoordinator) {
        useCoordinatorHubStore.getState().setProjectCoordinator(destination.hubProjectKey, destRef);
        void navigate({
          to: "/coordinator/$projectKey",
          params: { projectKey: destination.hubProjectKey },
        });
        return;
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(destRef),
      });
      return;
    }
    if (openMode === "linked") {
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: linkedThreadRouteParams({
          viaEnvironmentId,
          environmentId: destination.environmentId,
          threadId: destination.threadId,
        }),
      });
      return;
    }
    toastManager.add({
      type: "info",
      title: gt`Connect to ${{ label: destination.environmentLabel }} to open its Coordinator`,
    });
  };

  const handleInspectBubbledThread = (threadRef: ScopedThreadRef) => {
    openRightBoard();
    setRightPaneMode({ kind: "thread", workerRef: threadRef });
  };

  const libraryEnvironments = environments.map((env) => ({
    id: env.environmentId,
    label: env.label,
  }));

  const resolveFilePreviewTarget = (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId | null;
    readonly threadShell: EnvironmentThreadShell | null;
  }): CoordinatorFilePreviewTarget | null =>
    resolveCoordinatorLibraryFilePreviewTarget({
      environmentId: input.environmentId,
      threadId: input.threadId,
      threadShell: input.threadShell,
      connected: ownEnvironmentsById.get(input.environmentId)?.connected === true,
      projectGroup,
      allProjects,
      allThreadShellByKey,
      projectThreads,
      coordinatorRef,
    });

  const handleOpenLibraryThread = (item: ProjectLibraryItem) => {
    const envId = item.environmentId ?? targetEnvironmentId;
    if (envId === null || item.threadId === null) return;
    const ref = scopeThreadRef(envId, item.threadId);
    if (
      ownEnvironmentsById.get(envId)?.connected === true ||
      (coordinatorRef !== null && linkedEnvironmentLabels.has(envId))
    ) {
      openRightBoard();
      setRightPaneMode({
        kind: "thread",
        workerRef: ref,
        returnPane: rightPaneMode.kind === "library" ? "library" : "board",
      });
      return;
    }
    openThreadInMainView(ref);
  };

  const handleOpenLibraryFile = (item: ProjectLibraryItem) => {
    if (item.filePath === null) return;
    const itemEnvId = item.environmentId ?? targetEnvironmentId;
    const itemThreadRef =
      itemEnvId !== null && item.threadId !== null
        ? scopeThreadRef(itemEnvId, item.threadId)
        : null;
    const itemThreadShell =
      itemThreadRef !== null
        ? (allThreadShellByKey.get(scopedThreadKey(itemThreadRef)) ??
          readThreadShell(itemThreadRef))
        : null;
    if (
      itemEnvId !== null &&
      resolveFilePreviewTarget({
        environmentId: itemEnvId,
        threadId: item.threadId,
        threadShell: itemThreadShell,
      }) !== null
    ) {
      openRightBoard();
      setRightPaneMode({
        kind: "file",
        environmentId: itemEnvId,
        ...(item.threadId !== null ? { threadId: item.threadId } : {}),
        filePath: item.filePath,
        title: item.title.trim() || coordinatorFileBaseName(item.filePath),
        returnPane: rightPaneMode.kind === "library" ? "library" : "board",
      });
      return;
    }
    const ownEnv = itemEnvId !== null ? ownEnvironmentsById.get(itemEnvId) : undefined;
    const viaEnvironmentId = coordinatorRef?.environmentId ?? targetEnvironmentId;
    const openMode =
      itemEnvId === null
        ? "unavailable"
        : viaEnvironmentId !== null
          ? resolveLinkedThreadOpen({
              environmentId: itemEnvId,
              viaEnvironmentId,
              own: ownEnv,
              linked: linkedEnvironmentLabels.has(itemEnvId),
            })
          : ownEnv?.connected === true
            ? "direct"
            : "unavailable";
    const canOpenDirectFile = openMode === "direct" && ownEnv?.connected === true;
    if (itemEnvId !== null && canOpenDirectFile) {
      if (item.threadId !== null) {
        const ref = scopeThreadRef(itemEnvId, item.threadId);
        useRightPanelStore.getState().openFile(ref, item.filePath);
        openThreadInMainView(ref);
        return;
      }
      const envThread = projectThreads.find(
        (thread) =>
          thread.environmentId === itemEnvId &&
          thread.deletedAt === null &&
          thread.archivedAt === null,
      );
      if (envThread !== undefined) {
        const ref = scopeThreadRef(envThread.environmentId, envThread.id);
        useRightPanelStore.getState().openFile(ref, item.filePath);
        openThreadInMainView(ref);
        return;
      }
    }
    void navigator.clipboard?.writeText(item.filePath);
    toastManager.add({
      type: "info",
      title: gt`Copied remote file path`,
      description: item.filePath,
    });
  };

  const extraBubbledThreads: ReadonlyArray<ChildPendingThreadSource> = (() => {
    const byKey = new Map<string, ChildPendingThreadSource>();
    const consider = (thread: (typeof projectThreads)[number]) => {
      if (thread.deletedAt !== null || thread.archivedAt !== null) return;
      if (!thread.hasPendingApprovals && !thread.hasPendingUserInput) return;
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      const key = scopedThreadKey(ref);
      if (coordinatorKey !== null && key === coordinatorKey) return;
      if (byKey.has(key)) return;
      byKey.set(key, {
        thread: ref,
        title: thread.title,
        hasPendingApprovals: thread.hasPendingApprovals,
        hasPendingUserInput: thread.hasPendingUserInput,
      });
    };
    for (const thread of projectThreads) consider(thread);
    for (const card of dispatchedCards) {
      if (card.childShell !== null) consider(card.childShell);
    }
    return [...byKey.values()];
  })();

  const handleCreateCoordinatorThread = async () => {
    if (!projectGroup || !primaryProject || creatingCoordinator || !canCreate) return;
    const modelSelection = providerCandidate.defaultModelSelection;

    if (!modelSelection) {
      toastManager.add({
        type: "error",
        title: gt`No enabled provider available`,
        description: gt`Enable Antigravity or another provider in Settings → Providers first.`,
      });
      return;
    }

    if (await createCoordinator(projectGroup, modelSelection)) {
      if (explicitInstanceId === modelSelection.instanceId) {
        useCoordinatorHubStore.getState().setPreferredProviderInstanceId(modelSelection.instanceId);
      }
      setSetupChoice((current) => (current === setupChoice ? null : current));
      setRightPaneMode({ kind: "board" });
    }
  };

  const handleStopWorker = async (card: CoordinatorWorkerCardModel) => {
    if (
      !card.threadRef ||
      stoppingCardId !== null ||
      !operableEnvironmentIds.has(card.threadRef.environmentId)
    )
      return;
    setStoppingCardId(card.id);
    const result = await interruptTurnCommand({
      environmentId: card.threadRef.environmentId,
      input: { threadId: card.threadRef.threadId },
    });
    setStoppingCardId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not stop worker`,
      });
    }
  };

  const handleWakeCheckWorker = async (card: CoordinatorWorkerCardModel) => {
    if (!card.threadRef || wakingCardIds.has(card.id)) return;
    if (card.isRemote && card.remoteConnectionState !== "connected") {
      toastManager.add({
        type: "error",
        title: gt`Environment is offline`,
      });
      return;
    }
    if (!wakeCheckEnvironmentIds.has(card.threadRef.environmentId)) {
      toastManager.add({
        type: "error",
        title: gt`No permission to wake check`,
      });
      return;
    }
    setWakingCardIds((previous) => {
      const next = new Set(previous);
      next.add(card.id);
      return next;
    });
    const result = await wakeCheckCommand({
      environmentId: card.threadRef.environmentId,
      input: { threadId: card.threadRef.threadId },
    });
    setWakingCardIds((previous) => {
      if (!previous.has(card.id)) return previous;
      const next = new Set(previous);
      next.delete(card.id);
      return next;
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not send wake check`,
          ...(error instanceof Error ? { description: error.message } : {}),
        });
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Sent wake check to ${{ title: card.title }}`,
    });
  };

  const handleBindExistingThread = async (threadKeyValue: string | null) => {
    if (!projectGroup || !threadKeyValue || attachingThreadKey !== null) return;
    const matched = selectableProjectRootThreads.find(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === threadKeyValue,
    );
    if (!matched) return;
    const entry = providerEntriesByEnvironment
      .get(matched.environmentId)
      ?.get(matched.modelSelection.instanceId);
    const nextTitle = coordinatorAttachTitleUpdate(matched, entry);
    const targetProjectKey = projectGroup.projectKey;
    const matchedRef = scopeThreadRef(matched.environmentId, matched.id);
    if (nextTitle !== null) {
      if (!operableEnvironmentIds.has(matched.environmentId)) return;
      setAttachingThreadKey(threadKeyValue);
      const result = await updateThreadMetadata({
        environmentId: matched.environmentId,
        input: { threadId: matched.id, title: nextTitle },
      });
      setAttachingThreadKey(null);
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: gt`Failed to rename thread`,
            ...(error instanceof Error ? { description: error.message } : {}),
          });
        }
        return;
      }
    }
    setSetupChoice(null);
    useCoordinatorHubStore.getState().setProjectCoordinator(targetProjectKey, matchedRef);
    setRightPaneMode({ kind: "board" });
  };

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const maxWidth =
      insetWidth !== null ? Math.max(300, insetWidth - 360) : Number.POSITIVE_INFINITY;
    const renderedWidth = event.currentTarget.parentElement?.getBoundingClientRect().width;
    const startWidth =
      renderedWidth !== undefined && Number.isFinite(renderedWidth) && renderedWidth > 0
        ? Math.min(Math.round(renderedWidth), maxWidth)
        : Math.min(boardWidthPx, maxWidth);
    const ownerWindow = event.currentTarget.ownerDocument.defaultView ?? window;
    const onMove = (moveEvent: PointerEvent) => {
      const delta = startX - moveEvent.clientX;
      useCoordinatorHubStore
        .getState()
        .setBoardWidthPx(Math.min(clampCoordinatorBoardWidth(startWidth + delta), maxWidth));
    };
    const onUp = () => {
      ownerWindow.removeEventListener("pointermove", onMove);
      ownerWindow.removeEventListener("pointerup", onUp);
      ownerWindow.removeEventListener("pointercancel", onUp);
    };
    ownerWindow.addEventListener("pointermove", onMove);
    ownerWindow.addEventListener("pointerup", onUp);
    ownerWindow.addEventListener("pointercancel", onUp);
  };

  const coordinatorTerminal = useCoordinatorTerminal({
    projectKey: currentProjectKey,
    background,
    coordinatorRef,
    coordinatorShell: coordinatorThread,
    rightPaneMode,
    allThreadShellByKey,
    allProjects,
    ownEnvironmentsById,
    onBeforeOpenFromWorker: () => {
      if (!boardFits && sheetOpen) setSheetOpen(false);
    },
  });

  const hubParentPanel: SideChatParentPanel | null =
    coordinatorRef !== null
      ? {
          hostRef: coordinatorRef,
          openToolDiff: (target: ToolCallDiffTarget) => {
            useDiffPanelStore.getState().selectToolCall(coordinatorRef, target);
            openRightBoard();
            setRightPaneMode({ kind: "diff", workerRef: coordinatorRef });
          },
          runShellCommand: (command: string) =>
            coordinatorTerminal.onRunShellCommand(coordinatorRef, command),
        }
      : null;

  const contentArea = workspaceAreaProps(
    "coordinator",
    1,
    projectGroup ? gt`${{ project: projectGroup.displayName }} Coordinator` : gt`Coordinator`,
  );

  if (projectGroup === null) {
    return (
      <SidebarInset
        {...contentArea}
        role="main"
        inert={background || undefined}
        aria-hidden={background || undefined}
        className="flex h-svh min-h-0 flex-col overflow-hidden overscroll-y-none md:h-dvh"
      >
        <WorkspacePageHeader electron={isElectron} />
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              <T>Project not found</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>This project is unavailable or archived on the connected environments.</T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button render={<Link to="/" />} size="sm">
              <T>Back home</T>
            </Button>
          </EmptyContent>
        </Empty>
      </SidebarInset>
    );
  }

  const selectableProviders = providerCandidate.entries.filter(
    (entry) => entry.enabled && entry.isAvailable,
  );
  const displayNameCounts = new Map<string, number>();
  for (const entry of selectableProviders) {
    displayNameCounts.set(entry.displayName, (displayNameCounts.get(entry.displayName) ?? 0) + 1);
  }
  const formatProviderOptionLabel = (entry: ProviderInstanceEntry): string =>
    (displayNameCounts.get(entry.displayName) ?? 0) > 1
      ? `${entry.displayName} (${entry.instanceId})`
      : entry.displayName;

  const setupInstanceId = providerCandidate.selectedEntry?.instanceId ?? "";
  const selectedSetupEntry = providerCandidate.selectedEntry ?? undefined;
  const setupIsHardReadOnly = providerCandidate.isHardReadOnly;

  const activeThreadLabel = coordinatorThread
    ? (() => {
        const stripped = stripCoordinatorTitlePrefix(coordinatorThread.title);
        return stripped.toLowerCase() === projectGroup.displayName.trim().toLowerCase()
          ? gt`Coordinator`
          : stripped;
      })()
    : gt`Coordinator`;

  const showSoftModeStrip =
    coordinatorThread !== null &&
    !activeCoordinatorIsHardReadOnly &&
    softBannerDismissedKey !== coordinatorKey;

  const recentAttachThreads = selectableProjectRootThreads.slice(0, 4);
  const hasCoordinatorBreadcrumb =
    coordinatorThread !== null || selectableProjectRootThreads.length > 0;

  return (
    <HiddenThreadContext value={background}>
      <SidebarInset
        ref={setInsetElement}
        {...contentArea}
        role="main"
        inert={background || undefined}
        aria-hidden={background || undefined}
        data-testid="project-coordinator-hub"
        className="flex h-svh min-h-0 flex-row overflow-hidden overscroll-y-none md:h-dvh"
      >
        <div
          data-chat-column
          className="@container/hub-main flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
        >
          <WorkspacePageHeader
            data-chat-header
            electron={isElectron}
            reserveNativeControls={isElectron && !rightColumnDocked}
            className="gap-2 bg-background"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2 [-webkit-app-region:no-drag]">
              <WorkspaceBreadcrumb
                ariaLabel={gt`Project Coordinator`}
                className="min-w-0 flex-1 overflow-hidden"
              >
                <WorkspaceBreadcrumbItem
                  current={coordinatorThread === null}
                  className={cn(
                    "min-w-0",
                    hasCoordinatorBreadcrumb ? "shrink-0 @min-[28rem]/hub-main:shrink" : "shrink",
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <SharedTooltipTrigger
                      render={
                        <span className="inline-flex shrink-0 items-center">
                          <ProjectFavicon
                            project={projectGroup}
                            fallbackProjects={groupIconFallbacks(
                              projectGroup.memberProjects,
                              projectGroup,
                            )}
                            className="size-4 shrink-0"
                          />
                        </span>
                      }
                      label={projectGroup.displayName}
                      side="bottom"
                    />
                    <WorkspaceBreadcrumbText
                      className={cn(
                        "max-w-28 @min-[36rem]/hub-main:max-w-48 @min-[48rem]/hub-main:max-w-60",
                        hasCoordinatorBreadcrumb && "hidden @min-[28rem]/hub-main:block",
                      )}
                      dir={textDirection(projectGroup.displayName)}
                    >
                      {projectGroup.displayName}
                    </WorkspaceBreadcrumbText>
                  </span>
                </WorkspaceBreadcrumbItem>

                {hasCoordinatorBreadcrumb ? (
                  <>
                    <WorkspaceBreadcrumbSeparator className="hidden @min-[28rem]/hub-main:flex" />
                    <WorkspaceBreadcrumbItem current>
                      <Menu>
                        <MenuTrigger
                          render={
                            <button
                              type="button"
                              className="inline-flex h-7 min-w-0 max-w-44 cursor-pointer items-center gap-1 rounded-md px-1.5 text-sm font-medium text-foreground outline-none transition-colors hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[36rem]/hub-main:max-w-52 @min-[48rem]/hub-main:max-w-72"
                            />
                          }
                        >
                          <span className="min-w-0 truncate" dir={textDirection(activeThreadLabel)}>
                            {activeThreadLabel}
                          </span>
                          <ChevronDownIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                        </MenuTrigger>
                        <MenuPopup align="start" className="w-76">
                          {selectableProjectRootThreads.length > 0 ? (
                            <MenuGroup>
                              <MenuGroupLabel>
                                <T>Coordinator threads</T>
                              </MenuGroupLabel>
                              {selectableProjectRootThreads.slice(0, 10).map((thread) => {
                                const key = scopedThreadKey(
                                  scopeThreadRef(thread.environmentId, thread.id),
                                );
                                const isCurrent = key === coordinatorKey;
                                const entry = providerEntriesByEnvironment
                                  .get(thread.environmentId)
                                  ?.get(thread.modelSelection.instanceId);
                                return (
                                  <MenuItem
                                    key={key}
                                    disabled={attachingThreadKey !== null}
                                    onClick={() => void handleBindExistingThread(key)}
                                  >
                                    <ProviderBadgeIcon entry={entry} />
                                    <span
                                      className="min-w-0 flex-1 truncate"
                                      dir={textDirection(thread.title)}
                                    >
                                      {stripCoordinatorTitlePrefix(thread.title)}
                                    </span>
                                    <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                                      <RelativeTime timestamp={thread.updatedAt} />
                                    </span>
                                    {isCurrent ? (
                                      <CheckIcon
                                        aria-hidden
                                        className="size-3.5 shrink-0 text-foreground"
                                      />
                                    ) : null}
                                  </MenuItem>
                                );
                              })}
                            </MenuGroup>
                          ) : null}
                          {selectableProjectRootThreads.length > 0 ? <MenuSeparator /> : null}
                          <MenuItem
                            disabled={creatingCoordinator || !canCreate}
                            onClick={() => void handleCreateCoordinatorThread()}
                          >
                            <PlusIcon aria-hidden />
                            <T>New Coordinator</T>
                          </MenuItem>
                          {coordinatorRef !== null ? (
                            <MenuItem onClick={() => openThreadInMainView(coordinatorRef)}>
                              <ArrowUpRightIcon aria-hidden />
                              <T>Open Coordinator in full thread view</T>
                            </MenuItem>
                          ) : null}
                        </MenuPopup>
                      </Menu>
                    </WorkspaceBreadcrumbItem>
                  </>
                ) : null}
              </WorkspaceBreadcrumb>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
              {cloudMember && (
                <HubCloudEnvironment key={cloudMember.physicalProjectKey} member={cloudMember} />
              )}
              {coordinatorRef !== null ? (
                <CoordinatorRolloverControls
                  coordinatorRef={coordinatorRef}
                  canOperate={canOperate}
                />
              ) : null}
              {coordinatorThread !== null ? (
                <PopoverTrigger
                  handle={usageHandle}
                  openOnHover
                  render={
                    <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Usage limits`} />
                  }
                >
                  <ChartNoAxesColumnIcon aria-hidden />
                </PopoverTrigger>
              ) : null}
              {coordinatorThread !== null ? (
                activeCoordinatorIsHardReadOnly ? (
                  <SharedTooltipTrigger
                    render={
                      <span className="inline-flex h-6 items-center gap-1 rounded-full bg-success/10 px-1.5 text-2xs font-medium text-success-foreground @min-[46rem]/hub-main:px-2 dark:bg-success/16">
                        <ShieldCheckIcon aria-hidden className="size-3 shrink-0" />
                        <span className="hidden @min-[46rem]/hub-main:inline">
                          <T>Read-only lock</T>
                        </span>
                      </span>
                    }
                    label={gt`Running on a dedicated Coordinator provider instance with read-only tool lock.`}
                    side="bottom"
                  />
                ) : (
                  <SharedTooltipTrigger
                    render={
                      <Button
                        render={<Link to="/settings/providers" />}
                        size="xs-pill"
                        variant="warning-outline"
                        aria-label={gt`Soft mode`}
                      >
                        <ShieldAlertIcon aria-hidden className="size-3" />
                        <span className="hidden @min-[42rem]/hub-main:inline">
                          <T>Soft mode</T>
                        </span>
                      </Button>
                    }
                    label={gt`Switch this Coordinator to a dedicated Antigravity Coordinator or Claude Coordinator instance in Settings → Providers for hard read-only isolation.`}
                    side="bottom"
                  />
                )
              ) : null}

              <SharedTooltipTrigger
                render={<span className="flex shrink-0" />}
                label={coordinatorTerminal.toggleTooltipLabel}
                side="bottom"
              >
                <Toggle
                  pressed={coordinatorTerminal.terminalOpen}
                  onPointerEnter={
                    coordinatorTerminal.drawerAvailable ? preloadThreadTerminalDrawer : undefined
                  }
                  onFocus={
                    coordinatorTerminal.drawerAvailable ? preloadThreadTerminalDrawer : undefined
                  }
                  onPressedChange={coordinatorTerminal.onToggleTerminal}
                  aria-label={gt`Toggle terminal drawer`}
                  variant="ghost"
                  size="xs"
                  disabled={coordinatorTerminal.toggleDisabled}
                >
                  <PanelBottomIcon aria-hidden className="size-3.5" />
                </Toggle>
              </SharedTooltipTrigger>

              <SharedTooltipTrigger
                render={
                  <Button
                    render={
                      <Link
                        to="/settings/projects"
                        search={{ project: projectGroup.projectKey, machine: undefined }}
                      />
                    }
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Project settings`}
                  >
                    <SettingsIcon aria-hidden />
                  </Button>
                }
                label={gt`Project settings`}
                side="bottom"
              />
              {!boardDocked ? (
                <SharedTooltipTrigger
                  render={
                    <Button size="xs-pill" variant="outline" onClick={openRightBoard}>
                      {visibleGroups.needs_attention.length > 0 ? (
                        <span aria-hidden className="size-1.5 rounded-full bg-warning" />
                      ) : visibleGroups.running.length > 0 ? (
                        <span
                          aria-hidden
                          className="size-1.5 rounded-full bg-info animate-status-pulse"
                        />
                      ) : (
                        <PanelRightOpenIcon aria-hidden className="size-3.5" />
                      )}
                      <T>Desks</T>
                      {visibleCards.length > 0 ? (
                        <span className="tabular-nums text-muted-foreground">
                          {visibleCards.length}
                        </span>
                      ) : null}
                    </Button>
                  }
                  label={gt`Show worker board`}
                  side="bottom"
                />
              ) : null}
            </div>
          </WorkspacePageHeader>

          {coordinatorThread !== null && coordinatorRef !== null && hubParentPanel !== null ? (
            <>
              {showSoftModeStrip ? (
                <div className="mx-3 mb-1.5 flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-warning/25 bg-warning/6 px-3 py-1.5 text-xs text-warning-foreground sm:mx-5">
                  <div className="flex min-w-[14rem] flex-1 items-start gap-2">
                    <ShieldAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 text-2xs leading-relaxed">
                      <T>
                        Soft mode: add an Antigravity Coordinator instance in Providers and run the
                        read-only hook installer for hard isolation.
                      </T>
                    </span>
                  </div>
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    <Button
                      size="micro"
                      variant="ghost-warning"
                      onClick={() => copyToClipboard(HOOK_INSTALL_COMMAND)}
                    >
                      {isHookCommandCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                      <T>Copy command</T>
                    </Button>
                    <Button
                      render={<Link to="/settings/providers" />}
                      size="micro"
                      variant="warning-outline"
                    >
                      <SettingsIcon aria-hidden />
                      <T>Provider settings</T>
                    </Button>
                    <Button
                      size="icon-micro"
                      variant="ghost-warning"
                      aria-label={gt`Dismiss notice`}
                      onClick={() => setSoftBannerDismissedKey(coordinatorKey)}
                    >
                      <XIcon aria-hidden />
                    </Button>
                  </div>
                </div>
              ) : null}
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <BackgroundThreadContext value={background}>
                  <ChatView
                    key={scopedThreadKey(coordinatorRef)}
                    environmentId={coordinatorRef.environmentId}
                    threadId={coordinatorRef.threadId}
                    routeKind="server"
                    embedded={hubParentPanel}
                    embeddedPanelHost={{
                      docked: boardFits,
                      container: dockedPanelSlotElement,
                    }}
                    extraBubbledThreads={extraBubbledThreads}
                    onInspectChildThread={handleInspectBubbledThread}
                    embeddedUsage={{ handle: usageHandle, workers: workerModels }}
                  />
                </BackgroundThreadContext>
              </div>
            </>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 py-10 scrollbar-gutter-both">
              <div className="my-auto flex w-full max-w-lg flex-col gap-6">
                <div className="flex flex-col gap-3">
                  <div className="flex items-center gap-3">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-card shadow-xs">
                      <ProjectFavicon
                        project={projectGroup}
                        fallbackProjects={groupIconFallbacks(
                          projectGroup.memberProjects,
                          projectGroup,
                        )}
                        className="size-5"
                      />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-2xs font-medium tracking-wider text-muted-foreground uppercase">
                        <T>Project Coordinator</T>
                      </p>
                      <h1
                        className="truncate text-2xl font-medium tracking-tight text-foreground"
                        dir={textDirection(projectGroup.displayName)}
                      >
                        {projectGroup.displayName}
                      </h1>
                    </div>
                  </div>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    <T>
                      One read-only coordinator, many parallel desks. Plan goals and review results
                      here while isolated workers execute in worktrees.
                    </T>
                  </p>
                  <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-card/60 px-2.5 py-1">
                      <ShieldCheckIcon aria-hidden className="size-3 text-success-foreground" />
                      <T>Read-only planning</T>
                    </span>
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-card/60 px-2.5 py-1">
                      <GitBranchIcon aria-hidden className="size-3 text-info-foreground" />
                      <T>Parallel worktrees</T>
                    </span>
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-card/60 px-2.5 py-1">
                      <FileDiffIcon aria-hidden className="size-3 text-muted-foreground" />
                      <T>Side-by-side Diff</T>
                    </span>
                  </div>
                </div>

                <div className="flex flex-col gap-3 rounded-xl border border-border/70 bg-card/75 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      <T>Coordinator provider instance</T>
                    </span>
                    <Badge size="sm" variant={setupIsHardReadOnly ? "success" : "warning"}>
                      {setupIsHardReadOnly ? (
                        <>
                          <ShieldCheckIcon aria-hidden />
                          <T>Hard read-only ready</T>
                        </>
                      ) : (
                        <>
                          <ShieldAlertIcon aria-hidden />
                          <T>Needs dedicated instance</T>
                        </>
                      )}
                    </Badge>
                  </div>

                  {selectableProviders.length > 0 ? (
                    <Select
                      value={setupInstanceId || null}
                      onValueChange={(value) => {
                        if (value)
                          setSetupChoice({ projectKey: props.projectKey, instanceId: value });
                      }}
                    >
                      <SelectTrigger size="sm">
                        <SelectValue>
                          <span className="inline-flex min-w-0 items-center gap-2">
                            <ProviderBadgeIcon entry={selectedSetupEntry} />
                            <span className="truncate">
                              {selectedSetupEntry
                                ? formatProviderOptionLabel(selectedSetupEntry)
                                : gt`Select provider`}
                            </span>
                          </span>
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {selectableProviders.map((entry) => (
                          <SelectItem key={entry.instanceId} value={entry.instanceId}>
                            <span className="inline-flex min-w-0 items-center gap-2">
                              <ProviderBadgeIcon entry={entry} />
                              <span className="truncate">{formatProviderOptionLabel(entry)}</span>
                            </span>
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      <T>No enabled providers found on this environment.</T>
                    </p>
                  )}

                  {!setupIsHardReadOnly ? (
                    <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-background/70 p-3 text-2xs text-muted-foreground">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          <T>
                            1. Add an Antigravity provider named{" "}
                            <strong className="font-medium text-foreground">
                              Antigravity Coordinator
                            </strong>
                          </T>
                        </span>
                        <Button
                          render={<Link to="/settings/providers" />}
                          size="micro"
                          variant="outline"
                        >
                          <SettingsIcon aria-hidden />
                          <T>Open Providers</T>
                        </Button>
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <span>
                          <T>2. Run the read-only hook installer in PowerShell:</T>
                        </span>
                        <div className="flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-1.5">
                          <code className="min-w-0 flex-1 truncate font-mono text-3xs text-foreground">
                            {HOOK_INSTALL_COMMAND}
                          </code>
                          <Button
                            size="micro"
                            variant="ghost"
                            onClick={() => copyToClipboard(HOOK_INSTALL_COMMAND)}
                          >
                            {isHookCommandCopied ? (
                              <CheckIcon aria-hidden className="text-success-foreground" />
                            ) : (
                              <CopyIcon aria-hidden />
                            )}
                            <T>Copy</T>
                          </Button>
                        </div>
                      </div>
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      size="default"
                      className="flex-1"
                      disabled={
                        creatingCoordinator || !canCreate || selectableProviders.length === 0
                      }
                      onClick={() => void handleCreateCoordinatorThread()}
                    >
                      {creatingCoordinator ? <Spinner size="xs" /> : <PlusIcon aria-hidden />}
                      <T>Start Project Coordinator</T>
                    </Button>
                  </div>
                </div>

                {recentAttachThreads.length > 0 ? (
                  <section className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2 px-1">
                      <h2 className="text-2xs font-medium tracking-wider text-muted-foreground uppercase">
                        <T>Recent project threads</T>
                      </h2>
                      {selectableProjectRootThreads.length > recentAttachThreads.length ? (
                        <Select
                          value={null}
                          disabled={attachingThreadKey !== null}
                          onValueChange={(value) => void handleBindExistingThread(value)}
                        >
                          <SelectTrigger size="xs" variant="ghost" className="w-auto">
                            <SelectValue>
                              {gt`Browse all (${{ count: selectableProjectRootThreads.length }})`}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            {selectableProjectRootThreads.map((thread) => {
                              const key = scopedThreadKey(
                                scopeThreadRef(thread.environmentId, thread.id),
                              );
                              return (
                                <SelectItem key={key} value={key}>
                                  {thread.title}
                                </SelectItem>
                              );
                            })}
                          </SelectPopup>
                        </Select>
                      ) : null}
                    </div>
                    <div className="flex flex-col divide-y divide-border/50 overflow-hidden rounded-xl border border-border/60 bg-card/50">
                      {recentAttachThreads.map((thread) => {
                        const key = scopedThreadKey(
                          scopeThreadRef(thread.environmentId, thread.id),
                        );
                        const entry = providerEntriesByEnvironment
                          .get(thread.environmentId)
                          ?.get(thread.modelSelection.instanceId);
                        return (
                          <button
                            key={key}
                            type="button"
                            disabled={attachingThreadKey !== null}
                            onClick={() => void handleBindExistingThread(key)}
                            className="group flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-accent/50 disabled:pointer-events-none disabled:opacity-50"
                          >
                            <ProviderBadgeIcon entry={entry} />
                            <span
                              className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
                              dir={textDirection(thread.title)}
                            >
                              {thread.title}
                            </span>
                            <span className="shrink-0 text-2xs tabular-nums text-muted-foreground group-hover:hidden">
                              <RelativeTime timestamp={thread.updatedAt} />
                            </span>
                            <span className="hidden shrink-0 items-center gap-1 text-2xs font-medium text-foreground group-hover:inline-flex">
                              <T>Attach</T>
                              <ArrowRightIcon aria-hidden className="size-3" />
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                ) : null}
              </div>
            </div>
          )}

          {coordinatorTerminal.workerContextBanner !== null ? (
            <div
              data-testid="coordinator-terminal-context-bar"
              className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-muted/35 px-3 py-1 text-2xs text-muted-foreground"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <TerminalSquareIcon aria-hidden className="size-3 shrink-0 text-foreground/80" />
                <span className="truncate font-medium text-foreground">
                  {coordinatorTerminal.workerContextBanner.title}
                </span>
                {coordinatorTerminal.workerContextBanner.environmentLabel ? (
                  <span className="shrink-0 rounded-full bg-info/12 px-1.5 py-0.5 text-3xs font-medium text-info-foreground">
                    {coordinatorTerminal.workerContextBanner.environmentLabel}
                  </span>
                ) : null}
                {coordinatorTerminal.workerContextBanner.worktreeLabel ? (
                  <span className="hidden min-w-0 max-w-40 truncate font-mono text-3xs text-muted-foreground sm:inline">
                    {coordinatorTerminal.workerContextBanner.worktreeLabel}
                  </span>
                ) : null}
              </span>
              {coordinatorTerminal.workerContextBanner.canSwitchToCoordinator ? (
                <Button
                  size="micro"
                  variant="ghost"
                  onClick={coordinatorTerminal.onSwitchToCoordinatorTerminal}
                >
                  <T>Coordinator terminal</T>
                </Button>
              ) : null}
            </div>
          ) : null}
          <ChatTerminalDrawers
            activeThreadKey={coordinatorTerminal.activeTerminalKey}
            activeTerminalOpen={coordinatorTerminal.terminalOpen}
            composerHeight={coordinatorThread !== null ? 140 : 0}
            launchContext={coordinatorTerminal.launchContext}
            onTerminalOpenChange={coordinatorTerminal.onTerminalOpenChange}
            toggleShortcutLabel={coordinatorTerminal.toggleShortcutLabel}
            splitShortcutLabel={coordinatorTerminal.splitShortcutLabel}
            splitVerticalShortcutLabel={coordinatorTerminal.splitVerticalShortcutLabel}
            newShortcutLabel={coordinatorTerminal.newShortcutLabel}
            closeShortcutLabel={coordinatorTerminal.closeShortcutLabel}
            keybindings={coordinatorTerminal.keybindings}
            onAddTerminalContext={coordinatorTerminal.onAddTerminalContext}
          />
        </div>

        {rightColumnDocked ? (
          <div
            data-testid="coordinator-right-column"
            className="relative flex h-full min-h-0 shrink-0"
            style={{ width: `min(${boardWidthPx}px, max(300px, calc(100% - 360px)))` }}
          >
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={gt`Resize worker board`}
              onPointerDown={handleResizePointerDown}
              onDoubleClick={() =>
                useCoordinatorHubStore
                  .getState()
                  .setBoardWidthPx(DEFAULT_COORDINATOR_BOARD_WIDTH_PX)
              }
              className="group absolute inset-y-0 left-0 z-40 w-1.5 -translate-x-1/2 cursor-col-resize touch-none select-none"
            >
              <span
                aria-hidden
                className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-transparent transition-colors duration-150 group-hover:bg-primary/50 group-active:bg-primary/70"
              />
            </div>
            <div className="relative flex h-full min-h-0 w-full flex-col overflow-hidden">
              {boardOpen ? (
                <div
                  data-testid="coordinator-board-layer"
                  aria-hidden={auxiliaryPanelOpen || undefined}
                  inert={auxiliaryPanelOpen || undefined}
                  className={cn(
                    "flex h-full min-h-0 w-full flex-col",
                    auxiliaryPanelOpen && "pointer-events-none invisible",
                  )}
                >
                  <CoordinatorKanbanWall
                    electron={isElectron}
                    visible={!background && !auxiliaryPanelOpen}
                    mode={rightPaneMode}
                    scope={effectiveBoardScope}
                    coordinatorRef={coordinatorRef}
                    cards={visibleCards}
                    dispatchedCount={dispatchedCards.length}
                    projectTotalCount={allProjectCards.length}
                    providerEntriesByEnvironment={providerEntriesByEnvironment}
                    ownEnvironmentsById={ownEnvironmentsById}
                    linkedEnvironmentLabels={linkedEnvironmentLabels}
                    operableEnvironmentIds={operableEnvironmentIds}
                    wakeCheckEnvironmentIds={wakeCheckEnvironmentIds}
                    stoppingCardId={stoppingCardId}
                    wakingCardIds={wakingCardIds}
                    canOperate={canOperate}
                    parentPanel={hubParentPanel}
                    onRunShellCommand={coordinatorTerminal.onRunShellCommand}
                    contextEnvironmentId={targetEnvironmentId}
                    contextProjectId={targetProjectId}
                    environments={libraryEnvironments}
                    projectContextSnapshot={projectContextQuery.data}
                    projectContextPending={projectContextQuery.isPending}
                    projectContextError={projectContextQuery.error}
                    onRefreshProjectContext={projectContextQuery.refresh}
                    onOpenLibraryFile={handleOpenLibraryFile}
                    onOpenLibraryThread={handleOpenLibraryThread}
                    onScopeChange={(scope) =>
                      useCoordinatorHubStore
                        .getState()
                        .setBoardScope(projectGroup.projectKey, scope)
                    }
                    onModeChange={setRightPaneMode}
                    onBackFromDrillIn={handleBackFromDrillIn}
                    onCollapse={() =>
                      useCoordinatorHubStore.getState().setBoardOpen(projectGroup.projectKey, false)
                    }
                    onOpenMainView={openThreadInMainView}
                    onStopWorker={(card) => void handleStopWorker(card)}
                    onWakeCheckWorker={(card) => void handleWakeCheckWorker(card)}
                    resolveFilePreviewTarget={resolveFilePreviewTarget}
                    resolveRemoteCoordinator={resolveRemoteCoordinator}
                    onJumpToRemoteCoordinator={handleJumpToRemoteCoordinator}
                  />
                </div>
              ) : null}
              <div
                ref={setDockedPanelSlotElement}
                data-testid="coordinator-auxiliary-panel-slot"
                hidden={!auxiliaryPanelOpen}
                className={cn(
                  "flex h-full min-h-0 w-full flex-col border-l border-border/60 bg-background",
                  boardOpen && "absolute inset-0 z-10",
                  !auxiliaryPanelOpen && "hidden",
                )}
              />
            </div>
          </div>
        ) : null}

        {!boardFits ? (
          <RightPanelSheet
            open={sheetOpen && !auxiliaryPanelOpen && !background}
            animationDurationMs={panelAnimationDurationMs}
            onClose={() => setSheetOpen(false)}
          >
            <CoordinatorKanbanWall
              electron={isElectron}
              inSheet
              visible={sheetOpen && !auxiliaryPanelOpen && !background}
              mode={rightPaneMode}
              scope={effectiveBoardScope}
              coordinatorRef={coordinatorRef}
              cards={visibleCards}
              dispatchedCount={dispatchedCards.length}
              projectTotalCount={allProjectCards.length}
              providerEntriesByEnvironment={providerEntriesByEnvironment}
              ownEnvironmentsById={ownEnvironmentsById}
              linkedEnvironmentLabels={linkedEnvironmentLabels}
              operableEnvironmentIds={operableEnvironmentIds}
              wakeCheckEnvironmentIds={wakeCheckEnvironmentIds}
              stoppingCardId={stoppingCardId}
              wakingCardIds={wakingCardIds}
              canOperate={canOperate}
              parentPanel={hubParentPanel}
              onRunShellCommand={coordinatorTerminal.onRunShellCommand}
              contextEnvironmentId={targetEnvironmentId}
              contextProjectId={targetProjectId}
              environments={libraryEnvironments}
              projectContextSnapshot={projectContextQuery.data}
              projectContextPending={projectContextQuery.isPending}
              projectContextError={projectContextQuery.error}
              onRefreshProjectContext={projectContextQuery.refresh}
              onOpenLibraryFile={handleOpenLibraryFile}
              onOpenLibraryThread={handleOpenLibraryThread}
              onScopeChange={(scope) =>
                useCoordinatorHubStore.getState().setBoardScope(projectGroup.projectKey, scope)
              }
              onModeChange={setRightPaneMode}
              onBackFromDrillIn={handleBackFromDrillIn}
              onCollapse={() => setSheetOpen(false)}
              onOpenMainView={openThreadInMainView}
              onStopWorker={(card) => void handleStopWorker(card)}
              onWakeCheckWorker={(card) => void handleWakeCheckWorker(card)}
              resolveFilePreviewTarget={resolveFilePreviewTarget}
              resolveRemoteCoordinator={resolveRemoteCoordinator}
              onJumpToRemoteCoordinator={handleJumpToRemoteCoordinator}
            />
          </RightPanelSheet>
        ) : null}
      </SidebarInset>
    </HiddenThreadContext>
  );
}
