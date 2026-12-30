import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { botAllowsSendToUser, botFailure } from "@t3tools/client-runtime/state/bots";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  filterNonRolledBackSubagentShells,
  partitionProjectionSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import {
  BROWSER_PROFILE_MAX_COUNT,
  BROWSER_PROFILE_NAME_MAX_LENGTH,
  isBuiltInBrowserProfileId,
  resolveBrowserProfiles,
} from "@t3tools/contracts/browserProfile";
import { ThreadId, type BotId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type Bot, type BotUpsertInput } from "@t3tools/contracts/bots";
import { type PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { EyeIcon, PanelRightIcon, SquareMenuIcon, XIcon } from "lucide-react";
import { lazy, Suspense, useContext, useState } from "react";

import { isBrowserSettingsReadError } from "~/browser/openFileInPreview";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { ComposerHandleContext } from "~/composerHandleContext";
import { isElectron } from "~/env";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useRightPanelSurfaceClose } from "~/hooks/useRightPanelSurfaceClose";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  updateClientSettings,
} from "~/hooks/useSettings";
import { shortcutLabelForCommand } from "~/keybindings";
import type { SideChatParentPanel } from "~/lib/sideChatPane";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { linkedThreadRouteParams } from "~/linkedThreadSurface";
import { setActivePreviewTab, useThreadPreviewState } from "~/previewStateStore";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "~/rightPanelLayout";
import {
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "~/rightPanelStore";
import { botsEnvironment } from "~/state/bots";
import {
  useDescendantSubagentShells,
  useQuietThreadProjection,
  useQuietThreadShell,
  useReopenedRemoteTasks,
} from "~/state/entities";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentQuery } from "~/state/query";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { observeResize } from "~/lib/observeResize";
import ChatView from "../ChatView";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { ChatRightPanel } from "../chat/ChatRightPanel";
import { LinkedThreadPane } from "../chat/LinkedThreadPane";
import { RightPanelMaximizeControl } from "../chat/PanelLayoutControls";
import SideThreadPane from "../chat/SideThreadPane";
import { ThreadSubagentsPanel } from "../chat/ThreadSubagentsPanel";
import { hasActiveFamilySubagents } from "../chat/threadSubagentsPanel.logic";
import { addBrowserSurface } from "../preview/addBrowserSurface";
import { WorkspacePaneContext } from "../split/splitViewContext";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle } from "../ui/toggle";
import { botAvatarProps } from "./botConversation";
import { pendingBotSubagentRequest, useBotActivity, useRunningBotRoutines } from "./useBotActivity";
import { BotComposer } from "./BotComposer";
import { BotDetailsCard } from "./BotDetailsCard";
import {
  BotAvatar,
  buildBotRouteParams,
  type BotDrawerSection,
  type BotHubChat,
  type BotSpriteState,
} from "./botPresentation";
import { BotHubDrawer } from "./BotHubDrawer";
import { BotFullAccessOffer } from "./BotFullAccessOffer";
import { BotConfigureTruHubOffer } from "./BotConfigureTruHub";
import { BotOwnerGatewayOffer } from "./BotOwnerGatewayOffer";
import { BotSecretRequestCards } from "./BotSecretRequestCards";
import { BotRoutineProposals } from "./BotRoutineProposals";
import { BotGitHubSurface } from "./BotGitHubSurface";
import { botPanelSurfaces } from "./botPanel.logic";

const PreviewPanel = lazy(() =>
  import("../preview/PreviewPanel").then((module) => ({ default: module.PreviewPanel })),
);

const EMPTY_PENDING_SURFACES: ReadonlySet<string> = new Set();
const EMPTY_TERMINAL_LABELS: ReadonlyMap<string, string> = new Map();
const noop = () => undefined;

function getBotRightPanelShortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

export function BotHubPage({
  environmentId,
  botId,
  drawerSection,
  embedded = false,
  onDrawerSectionChange,
  chat,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly drawerSection: BotDrawerSection | null;
  readonly embedded?: boolean;
  readonly onDrawerSectionChange?: (next: BotDrawerSection | null) => void;
  /** Which conversation to show: a thread, or the new-conversation composer. */
  readonly chat?: BotHubChat | undefined;
}) {
  const gt = useGT();
  const pane = useContext(WorkspacePaneContext);
  const botsQuery = useEnvironmentQuery(botsEnvironment.list({ environmentId, input: {} }));
  const bot = botsQuery.data?.bots.find((entry) => entry.id === botId) ?? null;

  if (botsQuery.data === null && botsQuery.isPending) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {!embedded ? (
          <WorkspacePageHeader electron={isElectron} className="relative bg-background">
            <Skeleton className="h-5 w-40" />
          </WorkspacePageHeader>
        ) : null}
        <div className="grid gap-3 p-6">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      </div>
    );
  }

  if (bot === null) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {!embedded ? (
          <WorkspacePageHeader electron={isElectron} className="relative bg-background">
            <WorkspaceBreadcrumb ariaLabel={gt`Bots breadcrumb`}>
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate">
                  <T>Bots</T>
                </h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
          </WorkspacePageHeader>
        ) : null}
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              <T>Bot not found</T>
            </EmptyTitle>
            <EmptyDescription>
              {botsQuery.error ?? gt`This bot is no longer available.`}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            {pane?.isSplit ? (
              <div className="flex items-center gap-2">
                {pane.canGoBackInPane ? (
                  <Button size="sm" variant="outline" onClick={pane.onGoBackInPane}>
                    <T>Back</T>
                  </Button>
                ) : null}
                <Button size="sm" variant="outline" onClick={pane.onClosePane}>
                  <T>Close pane</T>
                </Button>
              </div>
            ) : (
              <Button size="sm" variant="outline" render={<Link to="/bots" />}>
                <T>Back to Bots</T>
              </Button>
            )}
          </EmptyContent>
        </Empty>
      </div>
    );
  }

  return (
    <BotHubBody
      key={`${environmentId}:${bot.id}:${chat ?? ""}`}
      environmentId={environmentId}
      bot={bot}
      chat={chat}
      drawerSection={drawerSection}
      onDrawerSectionChange={onDrawerSectionChange}
    />
  );
}

function BotHubBody({
  environmentId,
  bot,
  drawerSection,
  onDrawerSectionChange,
  chat,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly drawerSection: BotDrawerSection | null;
  readonly onDrawerSectionChange?: ((next: BotDrawerSection | null) => void) | undefined;
  readonly chat?: BotHubChat | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const canOperate = useAtomValue(botsEnvironment.upsert.permissionAtom(environmentId));
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const browserAvailable = usePreviewAvailable(environmentId);
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const prefersPlanSidebarSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const upsertBot = useAtomCommand(botsEnvironment.upsert, {
    label: "use brain folder",
    reportFailure: false,
  });
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [compact, setCompact] = useState(true);
  const [compactDetailsOpen, setCompactDetailsOpen] = useState(false);
  // Follow the actual container query, including split panes and sidebar resizing.
  const observeDetailsLayout = (row: HTMLDivElement | null) => {
    if (!row) return;
    const update = () => {
      const stacked = getComputedStyle(row).flexDirection === "column";
      setCompact(stacked);
      if (!stacked) setCompactDetailsOpen(false);
    };
    update();
    return observeResize(row, update);
  };
  const canFilterBotChat = botAllowsSendToUser(bot.toolPolicy);
  const [detailsPinnedWhilePanelOpen, setDetailsPinnedWhilePanelOpen] = useState(false);
  const [showBotWorkForThreadId, setShowBotWorkForThreadId] = useState<ThreadId | null>(null);
  const [workspaceLayoutElement, setWorkspaceLayoutElement] = useState<HTMLDivElement | null>(null);
  const [chatOverride, setChatOverride] = useState<
    { readonly mode: "new" } | { readonly mode: "thread"; readonly threadId: ThreadId } | null
  >(() =>
    chat === undefined
      ? null
      : chat === "new"
        ? { mode: "new" }
        : { mode: "thread", threadId: ThreadId.make(chat) },
  );

  const setDrawerSection = (next: BotDrawerSection | null) => {
    if (onDrawerSectionChange) {
      onDrawerSectionChange(next);
      return;
    }
    void navigate({
      to: "/bots/$environmentId/$botId",
      params: buildBotRouteParams(environmentId, bot.id),
      search: next === null ? {} : { tab: next },
      replace: true,
    });
  };

  const activeThreadId =
    chatOverride?.mode === "new" ? null : (chatOverride?.threadId ?? bot.latestThreadId ?? null);
  const showBotWork = activeThreadId !== null && showBotWorkForThreadId === activeThreadId;
  const setShowBotWork = (show: boolean) => setShowBotWorkForThreadId(show ? activeThreadId : null);
  const activeThreadRef =
    activeThreadId === null ? null : scopeThreadRef(environmentId, activeThreadId);
  const panelRef = activeThreadRef ?? scopeThreadRef(environmentId, ThreadId.make(`bot:${bot.id}`));
  const panelKey = scopedThreadKey(panelRef);

  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, panelRef),
  );
  const previewState = useThreadPreviewState(panelRef);
  const activeThreadShell = useQuietThreadShell(activeThreadRef);
  useOpenThreadFamily(activeThreadRef, activeThreadRef !== null && activeThreadShell === null);
  const activeThreadProjection = useQuietThreadProjection(activeThreadRef)?.projection ?? null;
  const rawChildSubagentShells = useDescendantSubagentShells(activeThreadRef);
  const reopenedRemoteTasks = useReopenedRemoteTasks(activeThreadRef);

  const { eligible: projectedSubagents, rolledBackOnlyChildThreadIds } =
    partitionProjectionSubagents(activeThreadProjection);
  const childSubagentShells = filterNonRolledBackSubagentShells(
    rawChildSubagentShells,
    rolledBackOnlyChildThreadIds,
  );
  const pendingSubagentTasks = (activeThreadShell?.pendingBackgroundTasks ?? []).flatMap((task) =>
    task.kind === "subagent" ? [task] : [],
  );
  const hasActiveSubagents = hasActiveFamilySubagents({
    projectedSubagents,
    pendingSubagentTasks,
    runningSubagentCount: activeThreadShell?.runningSubagentCount ?? 0,
    childSubagentShells,
    reopenedRemoteTaskIds: reopenedRemoteTasks,
  });
  const childSubagentPendingRequest = pendingBotSubagentRequest(childSubagentShells);
  const subagentsTabStatus =
    childSubagentPendingRequest === "approval"
      ? ("approval" as const)
      : childSubagentPendingRequest === "user_input"
        ? ("user_input" as const)
        : hasActiveSubagents
          ? ("running" as const)
          : null;

  const routines = useRunningBotRoutines(environmentId);
  const {
    state: botState,
    label: activity,
    needsYou,
  } = useBotActivity({
    bot,
    thread: activeThreadShell,
    routine: routines.get(bot.id),
    subagentsWorking: hasActiveSubagents,
    subagentRequest: childSubagentPendingRequest,
  });

  const supportedSurfaces = botPanelSurfaces(rightPanelState.surfaces, activeThreadRef !== null);
  const activeBotSurface =
    supportedSurfaces.find((surface) => surface.id === rightPanelState.activeSurfaceId) ?? null;
  const botRightPanelOpen = rightPanelState.isOpen && activeBotSurface !== null;
  const shouldUsePlanSidebarSheet = prefersPlanSidebarSheet && rightPanelState.maximized !== true;
  const rightPanelMaximized = botRightPanelOpen && rightPanelState.maximized === true;
  const detailsVisible = compact
    ? compactDetailsOpen
    : botRightPanelOpen
      ? detailsPinnedWhilePanelOpen
      : detailsOpen;

  const canOpenBrowser = browserAvailable && canOperatePreview;
  const browserDisabledReason = !canOperatePreview
    ? gt`Pair this client again with preview access to control browser previews.`
    : !browserAvailable
      ? gt`Browser previews are only available in the T3 Code desktop app.`
      : null;

  const {
    closeSurface: closeRightPanelSurface,
    closeSelectedSurfaces: closeSelectedRightPanelSurfaces,
    closeOtherSurfaces: closeOtherRightPanelSurfaces,
    closeSurfacesToRight: closeRightPanelSurfacesToRight,
    closeAllSurfaces: closeAllRightPanelSurfaces,
  } = useRightPanelSurfaceClose({
    threadRef: panelRef,
    terminalLabelsById: EMPTY_TERMINAL_LABELS,
  });

  const defaultBotProfileName = gt`Bot: ${{ name: bot.name }}`
    .trim()
    .slice(0, BROWSER_PROFILE_NAME_MAX_LENGTH);

  const ensureBotBrowserProfile = async () => {
    const profileId = bot.browserProfileId;
    if (profileId === undefined || isBuiltInBrowserProfileId(profileId)) return;
    await ensureClientSettingsHydrated().catch(() => undefined);
    const currentProfiles = getClientSettings().browserProfiles;
    const resolvedProfiles = resolveBrowserProfiles(currentProfiles);
    if (
      resolvedProfiles.some((profile) => profile.id === profileId) ||
      currentProfiles.length >= BROWSER_PROFILE_MAX_COUNT
    ) {
      return;
    }
    const name =
      defaultBotProfileName === ""
        ? bot.name.slice(0, BROWSER_PROFILE_NAME_MAX_LENGTH)
        : defaultBotProfileName;
    await updateClientSettings({
      browserProfiles: [...currentProfiles, { id: profileId, name, kind: "persistent" }],
    });
  };

  const createBrowserSurface = (profileId?: string, duplicateFrom?: PreviewSessionSnapshot) => {
    if (!canOpenBrowser) return;
    void addBrowserSurface({
      threadRef: panelRef,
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
            title: gt`Unable to open browser`,
            description: errorDisplayMessage(error, messages) ?? error.message,
          }),
        );
      }
    });
  };

  const openBotBrowser = async () => {
    if (!canOpenBrowser) return;
    setDetailsPinnedWhilePanelOpen(false);
    await ensureBotBrowserProfile();
    const targetProfileId = bot.browserProfileId;
    const existingSession =
      targetProfileId !== undefined
        ? Object.values(previewState.sessions).find(
            (session) => session.profileId === targetProfileId,
          )
        : previewState.activeTabId !== null
          ? previewState.sessions[previewState.activeTabId]
          : undefined;
    if (existingSession !== undefined) {
      useRightPanelStore.getState().openBrowser(panelRef, existingSession.tabId);
      setActivePreviewTab(panelRef, existingSession.tabId);
      return;
    }
    createBrowserSurface(targetProfileId);
  };

  const closeBotRightPanel = () => {
    setDetailsPinnedWhilePanelOpen(false);
    useRightPanelStore.getState().setMaximized(panelRef, false);
    useRightPanelStore.getState().close(panelRef);
  };

  const openBotSubagents = () => {
    if (activeThreadRef === null) return;
    if (botRightPanelOpen && activeBotSurface?.kind === "subagents") {
      closeBotRightPanel();
      return;
    }
    setDetailsPinnedWhilePanelOpen(false);
    useRightPanelStore.getState().open(activeThreadRef, "subagents");
  };

  const openSubagentsPanel = () => {
    if (activeThreadRef === null) return;
    useRightPanelStore.getState().open(activeThreadRef, "subagents");
  };

  const toggleRightPanelMaximized = () => {
    useRightPanelStore.getState().setMaximized(panelRef, !rightPanelMaximized);
  };

  const activateRightPanelSurface = (surface: RightPanelSurface) => {
    useRightPanelStore.getState().activateSurface(panelRef, surface.id);
    if (surface.kind === "preview" && surface.resourceId) {
      setActivePreviewTab(panelRef, surface.resourceId);
    }
  };

  const duplicateBrowserSurface = (surface: RightPanelSurface) => {
    if (surface.kind !== "preview" || !surface.resourceId) return;
    const snapshot = previewState.sessions[surface.resourceId];
    if (snapshot) createBrowserSurface(undefined, snapshot);
  };

  const openSurfaceInMainView = (
    surface: Extract<RightPanelSurface, { kind: "thread" | "linked-thread" }>,
  ) => {
    if (surface.kind === "linked-thread") {
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: linkedThreadRouteParams(surface),
      });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, surface.threadId)),
    });
  };

  const handleUseBrainFolder = async () => {
    if (!canOperate) return;
    const input: BotUpsertInput = {
      id: bot.id,
      name: bot.name,
      kind: bot.kind,
      ...(bot.avatar !== undefined ? { avatar: bot.avatar } : {}),
      instructions: bot.instructions,
      modelSelection: bot.modelSelection,
      runtimeMode: bot.runtimeMode,
      toolPolicy: bot.toolPolicy,
      wake: bot.wake,
      enabled: bot.enabled,
    };
    const result = await upsertBot({ environmentId, input });
    if (result._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`Could not switch to brain folder`,
        description: botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`,
      });
    }
  };

  const openFullThread = () => {
    if (activeThreadRef === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(activeThreadRef),
    });
  };

  const sideChatParentPanel: SideChatParentPanel | null =
    activeThreadRef === null
      ? null
      : {
          hostRef: activeThreadRef,
          openToolDiff: openFullThread,
          runShellCommand: openFullThread,
        };

  const rightPanelMaximizeShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "rightPanel.toggleMaximized",
  );

  return (
    <div {...workspaceAreaProps("chat", 1)} className="flex min-h-0 flex-1 flex-col bg-background">
      <WorkspacePageHeader electron={isElectron} className="relative bg-background">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <BotAvatar
            {...botAvatarProps(bot, environmentId)}
            state={botState}
            size="sm"
            className="size-[min(2rem,calc(var(--workspace-topbar-height)-0.75rem))]"
            interactive
          />
          <WorkspaceBreadcrumb ariaLabel={gt`Bot breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem current className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-1 items-baseline gap-2">
                <h1
                  dir="auto"
                  className={cn(
                    "truncate text-sm font-semibold tracking-tight",
                    activity ? "max-w-[70%] shrink-0" : "min-w-0",
                  )}
                >
                  {bot.name}
                </h1>
                {activity ? (
                  <>
                    <span aria-hidden className="shrink-0 text-muted-foreground/50">
                      ·
                    </span>
                    <p
                      dir="auto"
                      className={cn(
                        "min-w-0 truncate text-xs font-normal",
                        needsYou ? "text-warning-foreground" : "text-muted-foreground",
                      )}
                    >
                      {activity}
                    </p>
                  </>
                ) : null}
              </div>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </div>

        <div className="ms-auto flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
          {supportedSurfaces.length > 0 ? (
            <SharedTooltipTrigger
              render={
                <Toggle
                  className="relative shrink-0 [-webkit-app-region:no-drag]"
                  pressed={botRightPanelOpen}
                  onPressedChange={(pressed) => {
                    if (pressed) {
                      setDetailsPinnedWhilePanelOpen(false);
                      if (activeBotSurface === null && supportedSurfaces[0] !== undefined) {
                        useRightPanelStore
                          .getState()
                          .activateSurface(panelRef, supportedSurfaces[0].id);
                      } else {
                        useRightPanelStore.getState().show(panelRef);
                      }
                    } else {
                      closeBotRightPanel();
                    }
                  }}
                  aria-label={gt`Toggle side panel`}
                  variant="ghost"
                  size="sm"
                >
                  <PanelRightIcon className="size-4" />
                </Toggle>
              }
              label={gt`Toggle side panel`}
              side="bottom"
            />
          ) : null}
          {canFilterBotChat && activeThreadId !== null ? (
            <SharedTooltipTrigger
              render={
                <Toggle
                  pressed={showBotWork}
                  onPressedChange={setShowBotWork}
                  aria-label={gt`Show work`}
                  variant="ghost"
                  size="sm"
                >
                  <EyeIcon aria-hidden className="size-4" />
                </Toggle>
              }
              label={showBotWork ? gt`Hide work` : gt`Show work`}
              side="bottom"
            />
          ) : null}
          <SharedTooltipTrigger
            render={
              <Toggle
                className="relative shrink-0 [-webkit-app-region:no-drag]"
                pressed={detailsVisible}
                onPressedChange={(pressed) => {
                  const next = Boolean(pressed);
                  if (compact) {
                    setCompactDetailsOpen(next);
                  } else if (botRightPanelOpen) {
                    setDetailsPinnedWhilePanelOpen(next);
                  } else {
                    setDetailsOpen(next);
                  }
                }}
                aria-label={gt`Toggle bot details panel`}
                variant="ghost"
                size="sm"
              >
                <SquareMenuIcon className="size-4" />
              </Toggle>
            }
            label={gt`Toggle bot details`}
            side="bottom"
          />
        </div>
      </WorkspacePageHeader>

      <div ref={setWorkspaceLayoutElement} className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          className={cn(
            "@container/bot-pane relative flex min-h-0 min-w-0 flex-col overflow-hidden",
            rightPanelMaximized ? "w-0 flex-none" : "flex-1",
          )}
          inert={rightPanelMaximized}
          data-bot-pane
        >
          <div
            ref={observeDetailsLayout}
            className="relative flex min-h-0 flex-1 flex-col @[46rem]/bot-pane:flex-row"
          >
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <BotChatCanvas
                environmentId={environmentId}
                bot={bot}
                botState={botState}
                activeThreadId={activeThreadId}
                latestRunId={activeThreadShell?.latestRun?.runId ?? null}
                canOperate={canOperate}
                botChatOnly={canFilterBotChat && !showBotWork}
                botShowWork={canFilterBotChat && showBotWork}
                reserveDetailsCard={detailsVisible && !compact}
                onStartedThread={(threadId) => setChatOverride({ mode: "thread", threadId })}
                onResumeLatest={
                  chatOverride?.mode === "new" && bot.latestThreadId
                    ? () => setChatOverride(null)
                    : undefined
                }
              />
            </div>
            {detailsVisible ? (
              <BotDetailsCard
                environmentId={environmentId}
                bot={bot}
                activeThreadId={activeThreadId}
                activeSection={drawerSection}
                browserOpen={botRightPanelOpen && activeBotSurface?.kind === "preview"}
                subagentsOpen={
                  botRightPanelOpen &&
                  (activeBotSurface?.kind === "subagents" ||
                    activeBotSurface?.kind === "thread" ||
                    activeBotSurface?.kind === "linked-thread")
                }
                canOpenBrowser={canOpenBrowser}
                browserDisabledReason={browserDisabledReason}
                onOpenSection={(section) => setDrawerSection(section)}
                onOpenBrowser={() => void openBotBrowser()}
                onOpenSubagents={openBotSubagents}
                {...(canFilterBotChat
                  ? { showWork: showBotWork, onToggleShowWork: setShowBotWork }
                  : {})}
                onNewChat={() => {
                  setCompactDetailsOpen(false);
                  setShowBotWork(false);
                  setChatOverride({ mode: "new" });
                }}
              />
            ) : null}
          </div>
        </div>
        {botRightPanelOpen && activeBotSurface !== null ? (
          <ChatRightPanel
            sheet={shouldUsePlanSidebarSheet}
            workspaceLayoutElement={workspaceLayoutElement}
            widthStorageKey={`t3code:bot-panel-width:${environmentId}:${bot.id}`}
            sheetAnimationDurationMs={0}
            onCloseSheet={closeBotRightPanel}
            open={botRightPanelOpen}
            keybindings={keybindings}
            getShortcutContext={getBotRightPanelShortcutContext}
            maximized={rightPanelMaximized}
            layoutControls={
              <div className="mr-px flex items-center gap-1">
                <RightPanelMaximizeControl
                  maximized={rightPanelMaximized}
                  onToggle={toggleRightPanelMaximized}
                  shortcutLabel={rightPanelMaximizeShortcutLabel}
                />
                <SharedTooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="shrink-0 [-webkit-app-region:no-drag]"
                      aria-label={gt`Close side panel`}
                      onClick={closeBotRightPanel}
                    >
                      <XIcon className="size-4" />
                    </Button>
                  }
                  label={gt`Close side panel`}
                  side="bottom"
                />
              </div>
            }
            surfaces={supportedSurfaces}
            selectionScope={panelKey}
            environmentId={environmentId}
            activeSurfaceId={activeBotSurface.id}
            pendingSurfaceIds={EMPTY_PENDING_SURFACES}
            threadRef={panelRef}
            terminalLabelsById={EMPTY_TERMINAL_LABELS}
            onActivate={activateRightPanelSurface}
            onCloseSurface={closeRightPanelSurface}
            onCloseSelectedSurfaces={closeSelectedRightPanelSurfaces}
            onOpenInMainView={openSurfaceInMainView}
            onCloseOtherSurfaces={closeOtherRightPanelSurfaces}
            onCloseSurfacesToRight={closeRightPanelSurfacesToRight}
            onCloseAllSurfaces={closeAllRightPanelSurfaces}
            onMoveSurfaces={(surfaceIds, targetId) =>
              useRightPanelStore.getState().moveSurfaces(panelRef, surfaceIds, targetId)
            }
            onCopyFilePath={noop}
            onAddBrowser={() => void openBotBrowser()}
            onAddBrowserInProfile={(profileId) => createBrowserSurface(profileId)}
            onDuplicateBrowser={duplicateBrowserSurface}
            onAddTerminal={noop}
            onAddDiff={noop}
            onAddFiles={noop}
            onAddPullRequest={noop}
            onAddPullRequests={noop}
            onAddDevice={noop}
            onAddSubagents={activeThreadRef !== null ? openSubagentsPanel : undefined}
            browserAvailable={canOpenBrowser}
            terminalAvailable={false}
            diffAvailable={false}
            filesAvailable={false}
            pullRequestAvailable={false}
            pullRequestsAvailable={false}
            deviceAvailable={false}
            subagentsAvailable={activeThreadRef !== null}
            subagentsStatus={subagentsTabStatus}
          >
            {activeBotSurface.kind === "preview" ? (
              <Suspense fallback={null}>
                <PreviewPanel
                  mode="embedded"
                  threadRef={panelRef}
                  tabId={activeBotSurface.resourceId}
                  visible={botRightPanelOpen}
                />
              </Suspense>
            ) : activeBotSurface.kind === "pull-request" || activeBotSurface.kind === "issue" ? (
              <BotGitHubSurface
                surface={activeBotSurface}
                panelRef={panelRef}
                environmentId={environmentId}
                active={botRightPanelOpen}
                getShortcutContext={getBotRightPanelShortcutContext}
              />
            ) : activeBotSurface.kind === "subagents" && activeThreadRef !== null ? (
              <ThreadSubagentsPanel
                key={scopedThreadKey(activeThreadRef)}
                threadRef={activeThreadRef}
              />
            ) : activeBotSurface.kind === "thread" &&
              activeThreadRef !== null &&
              sideChatParentPanel !== null ? (
              <SideThreadPane
                key={activeBotSurface.id}
                parentRef={activeThreadRef}
                surface={activeBotSurface}
                parentPanel={sideChatParentPanel}
                onClose={() => closeRightPanelSurface(activeBotSurface)}
                onBackToSubagents={openSubagentsPanel}
                onOpenInMainView={() => openSurfaceInMainView(activeBotSurface)}
              />
            ) : activeBotSurface.kind === "linked-thread" && activeThreadRef !== null ? (
              <LinkedThreadPane
                key={activeBotSurface.id}
                panelRef={activeThreadRef}
                surface={activeBotSurface}
                visible={botRightPanelOpen}
                onBackToSubagents={openSubagentsPanel}
                onOpenInMainView={() => openSurfaceInMainView(activeBotSurface)}
                onClose={() => closeRightPanelSurface(activeBotSurface)}
              />
            ) : null}
          </ChatRightPanel>
        ) : null}
      </div>

      <BotHubDrawer
        environmentId={environmentId}
        bot={bot}
        botState={botState}
        canOperate={canOperate}
        drawerSection={drawerSection}
        setDrawerSection={setDrawerSection}
        onUseBrainFolder={() => void handleUseBrainFolder()}
      />
    </div>
  );
}

function BotChatCanvas({
  environmentId,
  bot,
  botState,
  activeThreadId,
  latestRunId,
  canOperate,
  botChatOnly,
  botShowWork,
  reserveDetailsCard,
  onStartedThread,
  onResumeLatest,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly botState: BotSpriteState;
  readonly activeThreadId: ThreadId | null;
  readonly latestRunId: string | null;
  readonly canOperate: boolean;
  readonly botChatOnly: boolean;
  readonly botShowWork: boolean;
  readonly reserveDetailsCard: boolean;
  readonly onStartedThread: (threadId: ThreadId) => void;
  readonly onResumeLatest?: (() => void) | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();

  if (activeThreadId !== null) {
    const threadRef = scopeThreadRef(environmentId, activeThreadId);
    const openFullThread = () => {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
    };
    const panel: SideChatParentPanel = {
      hostRef: threadRef,
      openToolDiff: openFullThread,
      runShellCommand: openFullThread,
    };
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <ChatView
              key={`${environmentId}:${activeThreadId}`}
              environmentId={environmentId}
              threadId={activeThreadId}
              routeKind="server"
              embedded={panel}
              hideModelPicker
              botConversation={bot}
              botChatOnly={botChatOnly}
              botShowWork={botShowWork}
              reserveDetailsCard={reserveDetailsCard}
              conversationHeader={
                <>
                  <BotFullAccessOffer
                    environmentId={environmentId}
                    bot={bot}
                    canOperate={canOperate}
                    className="mx-auto w-full max-w-(--chat-content-max-width) pt-3"
                  />
                  <BotOwnerGatewayOffer
                    environmentId={environmentId}
                    bot={bot}
                    canOperate={canOperate}
                    className="mx-auto w-full max-w-(--chat-content-max-width) pt-3"
                  />
                  <BotConfigureTruHubOffer
                    environmentId={environmentId}
                    bot={bot}
                    canOperate={canOperate}
                    className="mx-auto w-full max-w-(--chat-content-max-width) pt-3"
                  />
                  {activeThreadId === bot.latestThreadId ? (
                    <BotRoutineProposals
                      environmentId={environmentId}
                      bot={bot}
                      refreshKey={latestRunId}
                      className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-2 pt-3"
                    />
                  ) : null}
                </>
              }
              composerBanner={
                <BotSecretRequestCards
                  environmentId={environmentId}
                  botId={bot.id}
                  threadId={activeThreadId}
                  placement="composer"
                />
              }
            />
          </ComposerHandleContext>
        </BackgroundThreadContext>
      </div>
    );
  }

  return (
    <div
      {...workspaceAreaProps("conversation", 1, gt`Conversation`)}
      className="relative flex min-h-0 flex-1 flex-col bg-background"
    >
      {/* Keep the conversation background full-bleed while padding content clear of the floating details card. */}
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col",
          reserveDetailsCard && "bot-composer-details-lane",
        )}
      >
        <BotFullAccessOffer
          environmentId={environmentId}
          bot={bot}
          canOperate={canOperate}
          className="mx-auto w-full max-w-3xl px-4 pt-3"
        />
        <BotOwnerGatewayOffer
          environmentId={environmentId}
          bot={bot}
          canOperate={canOperate}
          className="mx-auto w-full max-w-3xl px-4 pt-3"
        />
        <BotConfigureTruHubOffer
          environmentId={environmentId}
          bot={bot}
          canOperate={canOperate}
          className="mx-auto w-full max-w-3xl px-4 pt-3"
        />
        <BotComposer
          botState={botState}
          onResumeLatest={onResumeLatest}
          environmentId={environmentId}
          bot={bot}
          canOperate={canOperate}
          onStartedThread={onStartedThread}
          composerBanner={
            <BotSecretRequestCards
              environmentId={environmentId}
              botId={bot.id}
              placement="composer"
            />
          }
        />
      </div>
    </div>
  );
}
