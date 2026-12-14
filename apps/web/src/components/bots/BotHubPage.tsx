import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  filterNonRolledBackSubagentShells,
  partitionProjectionSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import {
  AuthPreviewOperateScope,
  BROWSER_PROFILE_MAX_COUNT,
  BROWSER_PROFILE_NAME_MAX_LENGTH,
  isBuiltInBrowserProfileId,
  resolveBrowserProfiles,
  ThreadId,
  type Bot,
  type BotId,
  type BotUpsertInput,
  type EnvironmentId,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { INSTALL_IDENTITY } from "@t3tools/shared/installIdentity";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, msg, useGT, useMessages } from "gt-react";
import {
  BookOpenIcon,
  BrainIcon,
  Clock3Icon,
  CloudIcon,
  CopyIcon,
  PanelRightIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  SquareMenuIcon,
  Trash2Icon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, useContext, useState } from "react";

import { isBrowserSettingsReadError } from "~/browser/openFileInPreview";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { ComposerHandleContext } from "~/composerHandleContext";
import { isElectron } from "~/env";
import { useEnvironmentIdentities } from "~/state/environments";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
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
import { BotSkillsPanel } from "../settings/BotSkillsPanel";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { WorkspacePaneContext } from "../split/splitViewContext";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Skeleton } from "../ui/skeleton";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle } from "../ui/toggle";
import { ToggleGroup, Toggle as ToggleGroupItem } from "../ui/toggle-group";
import { BotBrainPanel } from "./BotBrainPanel";
import { BotComposer } from "./BotComposer";
import { BotConfirmDialog } from "./BotConfirmDialog";
import { BotDetailsCard } from "./BotDetailsCard";
import { BotEditorForm, botToDraft } from "./BotEditorForm";
import {
  BotAvatar,
  buildBotRouteParams,
  parseBotDrawerSection,
  type BotDrawerSection,
  type BotSpriteState,
} from "./botPresentation";
import { BotHostingPanel } from "./BotHosting";
import { BotRoutinesTab } from "./BotRoutinesTab";
import { BotSafetyPanel, type BotAuditFeed } from "./BotSafetyPanel";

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

const DRAWER_LABELS = {
  brain: msg({ context: "bot drawer section" })`Brain`,
  routines: msg({ context: "bot drawer section" })`Routines`,
  skills: msg({ context: "bot drawer section" })`Skills`,
  tools: msg({ context: "bot drawer section" })`Tools`,
  safety: msg({ context: "bot drawer section" })`Safety`,
  hosting: msg({ context: "bot drawer section" })`Hosting`,
  computer: msg({ context: "bot drawer section" })`Computer`,
  settings: msg({ context: "bot drawer section" })`Settings`,
} as const satisfies Record<BotDrawerSection, unknown>;

export function BotHubPage({
  environmentId,
  botId,
  drawerSection,
  embedded = false,
  onDrawerSectionChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly drawerSection: BotDrawerSection | null;
  readonly embedded?: boolean;
  readonly onDrawerSectionChange?: (next: BotDrawerSection | null) => void;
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
      key={`${environmentId}:${bot.id}`}
      environmentId={environmentId}
      bot={bot}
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
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly drawerSection: BotDrawerSection | null;
  readonly onDrawerSectionChange?: ((next: BotDrawerSection | null) => void) | undefined;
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
  const identities = useEnvironmentIdentities();
  const hostLabel =
    identities.find((identity) => identity.environmentId === environmentId)?.label ?? environmentId;
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [detailsPinnedWhilePanelOpen, setDetailsPinnedWhilePanelOpen] = useState(false);
  const [workspaceLayoutElement, setWorkspaceLayoutElement] = useState<HTMLDivElement | null>(null);
  const [chatOverride, setChatOverride] = useState<
    { readonly mode: "new" } | { readonly mode: "thread"; readonly threadId: ThreadId } | null
  >(null);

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
  const childSubagentPendingRequest = childSubagentShells.reduce<"approval" | "user_input" | null>(
    (acc, shell) => {
      if (acc === "approval") return acc;
      const kind = subagentRequest(shell);
      return kind === "approval" ? "approval" : (acc ?? kind);
    },
    null,
  );
  const subagentsTabStatus =
    childSubagentPendingRequest === "approval"
      ? ("approval" as const)
      : childSubagentPendingRequest === "user_input"
        ? ("user_input" as const)
        : hasActiveSubagents
          ? ("running" as const)
          : null;

  const botWorking =
    (activeThreadShell !== null && isThreadWorking(activeThreadShell)) || hasActiveSubagents;
  const botState: BotSpriteState = !bot.enabled
    ? "off"
    : botWorking
      ? "working"
      : activeThreadShell?.hasPendingApprovals ||
          activeThreadShell?.hasPendingUserInput ||
          childSubagentPendingRequest !== null
        ? "ready"
        : "idle";

  const supportedSurfaces = rightPanelState.surfaces.filter(
    (surface) =>
      surface.kind === "preview" ||
      (activeThreadRef !== null &&
        (surface.kind === "subagents" ||
          surface.kind === "thread" ||
          surface.kind === "linked-thread")),
  );
  const activeBotSurface =
    supportedSurfaces.find((surface) => surface.id === rightPanelState.activeSurfaceId) ?? null;
  const botRightPanelOpen = rightPanelState.isOpen && activeBotSurface !== null;
  const shouldUsePlanSidebarSheet = prefersPlanSidebarSheet && rightPanelState.maximized !== true;
  const rightPanelMaximized = botRightPanelOpen && rightPanelState.maximized === true;
  const detailsVisible = botRightPanelOpen ? detailsPinnedWhilePanelOpen : detailsOpen;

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

  const resolvePreviewRuntimeTabId = (tabId: string) =>
    previewRuntimeTabId(panelRef, previewState.serverEpoch, tabId);

  return (
    <div {...workspaceAreaProps("chat", 1)} className="flex min-h-0 flex-1 flex-col bg-background">
      <WorkspacePageHeader electron={isElectron} className="relative bg-background">
        <div className="flex min-w-0 items-center gap-3">
          <BotAvatar
            seed={bot.id}
            avatar={bot.avatar}
            enabled={bot.enabled}
            state={botState}
            size="md"
            interactive
          />
          <WorkspaceBreadcrumb ariaLabel={gt`Bot breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate text-lg font-semibold tracking-tight">{bot.name}</h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          {!bot.enabled ? (
            <Badge variant="outline">
              <T>Off</T>
            </Badge>
          ) : null}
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
          <SharedTooltipTrigger
            render={
              <Toggle
                className="relative shrink-0 [-webkit-app-region:no-drag]"
                pressed={detailsVisible}
                onPressedChange={(pressed) => {
                  const next = Boolean(pressed);
                  if (botRightPanelOpen) {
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
            "relative flex min-h-0 min-w-0 flex-col overflow-hidden",
            rightPanelMaximized ? "w-0 flex-none" : "flex-1",
          )}
          inert={rightPanelMaximized}
        >
          <BotChatCanvas
            environmentId={environmentId}
            bot={bot}
            botState={botState}
            activeThreadId={activeThreadId}
            canOperate={canOperate}
            onStartedThread={(threadId) => setChatOverride({ mode: "thread", threadId })}
            onResumeLatest={
              chatOverride?.mode === "new" && bot.latestThreadId
                ? () => setChatOverride(null)
                : undefined
            }
          />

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
              onNewChat={() => {
                setDetailsOpen(false);
                setDetailsPinnedWhilePanelOpen(false);
                setChatOverride({ mode: "new" });
              }}
            />
          ) : null}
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
            previewSessions={previewState.sessions}
            desktopByTabId={previewState.desktopByTabId}
            previewRuntimeTabId={resolvePreviewRuntimeTabId}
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

      <Sheet
        open={drawerSection !== null}
        onOpenChange={(open) => {
          if (!open) setDrawerSection(null);
        }}
      >
        <SheetPopup side="right" variant="inset" className="max-w-2xl">
          {drawerSection !== null ? (
            <>
              <div className="border-b border-border/60">
                <SheetHeader>
                  <div className="flex min-w-0 items-center gap-2 pe-8">
                    <BotAvatar
                      seed={bot.id}
                      avatar={bot.avatar}
                      enabled={bot.enabled}
                      state={botState}
                      size="sm"
                    />
                    <SheetTitle>
                      <span className="block truncate">{bot.name}</span>
                    </SheetTitle>
                  </div>
                  <ToggleGroup
                    aria-label={gt`Bot sections`}
                    className="mt-1 w-full *:flex-1"
                    value={[drawerSection]}
                    onValueChange={(next) => {
                      const picked = parseBotDrawerSection(next[0]);
                      if (picked !== null) setDrawerSection(picked);
                    }}
                  >
                    <ToggleGroupItem value="brain">
                      <BrainIcon className="size-3.5" />
                      <span>{messages(DRAWER_LABELS.brain)}</span>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="routines">
                      <Clock3Icon className="size-3.5" />
                      <span>{messages(DRAWER_LABELS.routines)}</span>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="skills">
                      <BookOpenIcon className="size-3.5" />
                      <span>{messages(DRAWER_LABELS.skills)}</span>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="tools">
                      <WrenchIcon className="size-3.5" />
                      <span>{messages(DRAWER_LABELS.tools)}</span>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="safety">
                      <ShieldIcon className="size-3.5" />
                      <span>{messages(DRAWER_LABELS.safety)}</span>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="hosting">
                      <CloudIcon className="size-3.5" />
                      <span>{messages(DRAWER_LABELS.hosting)}</span>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="settings">
                      <SlidersHorizontalIcon className="size-3.5" />
                      <span>{messages(DRAWER_LABELS.settings)}</span>
                    </ToggleGroupItem>
                  </ToggleGroup>
                </SheetHeader>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-5">
                {drawerSection === "brain" ? (
                  <BotBrainPanel
                    environmentId={environmentId}
                    bot={bot}
                    {...(canOperate && bot.brainPath === undefined
                      ? { onUseBrainFolder: () => void handleUseBrainFolder() }
                      : {})}
                  />
                ) : drawerSection === "routines" ? (
                  <BotRoutinesTab environmentId={environmentId} bot={bot} />
                ) : drawerSection === "skills" ? (
                  <SettingsSection
                    id="bot-skills-section"
                    title={gt`Skills and behaviours`}
                    description={gt`Versioned Claude skills this bot loads, pending proposals waiting for your review, and built-in behaviours.`}
                  >
                    <div className="px-3 py-3 sm:px-4">
                      <BotSkillsPanel
                        environmentId={environmentId}
                        botId={bot.id}
                        canOperate={canOperate}
                      />
                    </div>
                  </SettingsSection>
                ) : drawerSection === "safety" ? (
                  <BotSafetyTab environmentId={environmentId} bot={bot} canOperate={canOperate} />
                ) : drawerSection === "hosting" ? (
                  <BotHostingPanel
                    botName={bot.name}
                    sourceLabel={hostLabel}
                    canOperate={canOperate}
                  />
                ) : drawerSection === "computer" ? (
                  <Empty>
                    <EmptyHeader>
                      <EmptyTitle>{messages(DRAWER_LABELS.computer)}</EmptyTitle>
                      <EmptyDescription>
                        <T>
                          Bot computers run on TruSphere. Move this bot to TruSphere Always-On to
                          give it one.
                        </T>
                      </EmptyDescription>
                    </EmptyHeader>
                    <EmptyContent>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setDrawerSection("hosting")}
                      >
                        <T>Open Hosting</T>
                      </Button>
                    </EmptyContent>
                  </Empty>
                ) : drawerSection === "tools" ? (
                  <BotToolsSection
                    environmentId={environmentId}
                    bot={bot}
                    onEditSettings={() => setDrawerSection("settings")}
                  />
                ) : (
                  <BotSettingsSection
                    environmentId={environmentId}
                    bot={bot}
                    canOperate={canOperate}
                  />
                )}
              </div>
            </>
          ) : null}
        </SheetPopup>
      </Sheet>
    </div>
  );
}

function BotChatCanvas({
  environmentId,
  bot,
  botState,
  activeThreadId,
  canOperate,
  onStartedThread,
  onResumeLatest,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly botState: BotSpriteState;
  readonly activeThreadId: ThreadId | null;
  readonly canOperate: boolean;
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
              activeBotId={bot.id}
            />
          </ComposerHandleContext>
        </BackgroundThreadContext>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-10 text-center">
        <BotAvatar
          seed={bot.id}
          avatar={bot.avatar}
          enabled={bot.enabled}
          state={botState}
          size="xl"
          interactive
          className="mb-3"
        />
        <h2 className="text-base font-medium text-foreground">{bot.name}</h2>
        <p className="mt-1 max-w-md whitespace-pre-line text-sm text-muted-foreground line-clamp-3">
          {bot.instructions.trim() !== ""
            ? bot.instructions.trim()
            : gt`Send a message to start a conversation with this bot. It uses its allowed tools without asking; see what it can do in Settings.`}
        </p>
        {onResumeLatest ? (
          <Button size="xs" variant="ghost" className="mt-3" onClick={onResumeLatest}>
            <T>Back to latest chat</T>
          </Button>
        ) : null}
        {!bot.enabled ? (
          <p className="mt-3 text-xs text-muted-foreground">
            <T>This bot is turned off. Enable it in Bot details to start a conversation.</T>
          </p>
        ) : null}
      </div>

      <BotComposer
        environmentId={environmentId}
        bot={bot}
        canOperate={canOperate}
        onStartedThread={onStartedThread}
      />
    </div>
  );
}

function BotToolsSection({
  environmentId,
  bot,
  onEditSettings,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly onEditSettings: () => void;
}) {
  const gt = useGT();
  const relayEnvId = useTeamRelayChatEnvironmentId();
  const { copyToClipboard } = useCopyToClipboard();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const slackCommand = `${INSTALL_IDENTITY.cliBinName} bot-connect slack ${bot.id} < slack-credentials.json`;
  const gmailCommand = `${INSTALL_IDENTITY.cliBinName} bot-connect gmail ${bot.id} < gmail-credentials.json`;

  const copyCmd = (key: string, command: string) => {
    copyToClipboard(command, undefined);
    setCopiedKey(key);
  };

  return (
    <div className="grid gap-8">
      <SettingsSection
        id="bot-tool-policy"
        title={gt`Tool fence and MCP servers`}
        description={gt`A bot may only call tools matched by an allow glob and not excluded by deny. MCP servers not attached here are invisible to the bot.`}
        headerAction={
          <Button size="xs" variant="outline" onClick={onEditSettings}>
            <T>Edit in Settings</T>
          </Button>
        }
      >
        <SettingsRow
          title={gt`Attached MCP servers`}
          description={
            bot.toolPolicy.mcpServers.length === 0 ? (
              gt`None attached`
            ) : (
              <span className="mt-1 flex flex-wrap gap-1.5">
                {bot.toolPolicy.mcpServers.map((server) => (
                  <Badge key={server} variant="outline">
                    {server}
                  </Badge>
                ))}
              </span>
            )
          }
        />
        <SettingsRow
          title={gt`Allowed tools`}
          description={
            bot.toolPolicy.allow.length === 0 ? (
              gt`None allowed (bot can only reply in text)`
            ) : (
              <span className="mt-1 flex flex-wrap gap-1.5">
                {bot.toolPolicy.allow.map((glob) => (
                  <Badge key={glob} variant="outline">
                    {glob}
                  </Badge>
                ))}
              </span>
            )
          }
        />
        <SettingsRow
          title={gt`Denied tools`}
          description={
            bot.toolPolicy.deny.length === 0 ? (
              gt`None explicitly denied`
            ) : (
              <span className="mt-1 flex flex-wrap gap-1.5">
                {bot.toolPolicy.deny.map((glob) => (
                  <Badge key={glob} variant="outline">
                    {glob}
                  </Badge>
                ))}
              </span>
            )
          }
        />
        <SettingsRow
          title={gt`MCP gateway`}
          description={
            bot.gateway
              ? gt`Connected as "${{ name: bot.gateway.name }}" (${{ url: bot.gateway.mcpUrl }}). Each turn exchanges bot credentials for a short-lived token in the asker's name.`
              : gt`Not configured. Enable Gateway in Settings to reach an OAuth token-exchange MCP server on behalf of whoever asked.`
          }
          control={
            <Badge variant={bot.gateway ? "success" : "outline"}>
              {bot.gateway ? <T>Configured</T> : <T>Off</T>}
            </Badge>
          }
        />
      </SettingsSection>

      <SettingsSection
        id="bot-channels"
        title={gt`Channels and connectors`}
        description={gt`Where this bot receives messages, posts replies, and watches for event triggers.`}
      >
        <SettingsRow
          title={gt`T3 Code`}
          description={gt`Always available from this workspace. Approvals for turns you start appear inline here.`}
          control={
            <Badge variant="success">
              <T>Active</T>
            </Badge>
          }
        />
        <SettingsRow
          title={gt`Team Relay`}
          description={
            relayEnvId !== null
              ? bot.kind === "team"
                ? gt`Team bots wait for a relay Admin to approve them before teammates can message them in Messaging.`
                : gt`Personal bots stay private to you on this server.`
              : gt`Turn on Team Relay in Settings → Labs to share team bots with your organization.`
          }
          control={
            relayEnvId !== null ? (
              <Button size="xs" variant="outline" render={<Link to="/bots/org" />}>
                <T>Org team bots</T>
              </Button>
            ) : (
              <Button size="xs" variant="outline" render={<Link to="/settings/labs" />}>
                <T>Settings → Labs</T>
              </Button>
            )
          }
        />
        <SettingsRow
          title={gt`Slack app`}
          description={gt`Connect a dedicated Slack Socket Mode app for this bot on host ${{ env: environmentId.slice(0, 8) }} by piping its credentials JSON to the CLI command.`}
          control={
            <Button size="xs" variant="outline" onClick={() => copyCmd("slack", slackCommand)}>
              <CopyIcon className="size-3" />
              {copiedKey === "slack" ? <T>Copied</T> : <T>Copy CLI command</T>}
            </Button>
          }
        >
          <code className="mt-1.5 block overflow-x-auto rounded bg-muted/50 px-2 py-1 font-mono text-xs text-muted-foreground">
            {slackCommand}
          </code>
        </SettingsRow>
        <SettingsRow
          title={gt`Google mailbox (Gmail)`}
          description={gt`Watch a dedicated Google mailbox for gmail_received routines by piping the service-account JSON to the CLI command on the bot's host.`}
          control={
            <Button size="xs" variant="outline" onClick={() => copyCmd("gmail", gmailCommand)}>
              <CopyIcon className="size-3" />
              {copiedKey === "gmail" ? <T>Copied</T> : <T>Copy CLI command</T>}
            </Button>
          }
        >
          <code className="mt-1.5 block overflow-x-auto rounded bg-muted/50 px-2 py-1 font-mono text-xs text-muted-foreground">
            {gmailCommand}
          </code>
        </SettingsRow>
      </SettingsSection>
    </div>
  );
}

function BotSettingsSection({
  environmentId,
  bot,
  canOperate,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const remove = useAtomCommand(botsEnvironment.delete, {
    label: "delete bot",
    reportFailure: false,
  });
  const [deleteFailure, setDeleteFailure] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const deleteBot = async () => {
    setDeleteFailure(null);
    setDeleting(true);
    const result = await remove({ environmentId, input: { id: bot.id } });
    setDeleting(false);
    setConfirmingDelete(false);
    if (result._tag !== "Success") {
      setDeleteFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
      return;
    }
    void navigate({ to: "/bots", replace: true });
  };

  return (
    <div className="grid gap-8">
      <BotEditorForm
        key={`${bot.id}:${bot.updatedAt}`}
        environmentId={environmentId}
        initial={botToDraft(bot)}
        showCancel={false}
        saveLabel={gt`Save changes`}
      />

      <SettingsSection id="bot-danger-zone" title={gt`Danger zone`}>
        {deleteFailure ? (
          <p role="alert" className="px-3 py-2 text-sm text-destructive sm:px-4">
            {deleteFailure}
          </p>
        ) : null}
        <SettingsRow
          title={gt`Delete ${{ name: bot.name }}`}
          description={gt`Stops running turns and removes this bot. Past conversation threads remain archived and fenced.`}
          control={
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={!canOperate}
              onClick={() => setConfirmingDelete(true)}
            >
              <Trash2Icon className="size-3.5" />
              <T>Delete bot</T>
            </Button>
          }
        />
      </SettingsSection>
      <BotConfirmDialog
        open={confirmingDelete}
        busy={deleting}
        title={gt`Delete "${{ name: bot.name }}"?`}
        description={gt`This cannot be undone.`}
        confirmLabel={<T>Delete bot</T>}
        onConfirm={() => void deleteBot()}
        onOpenChange={setConfirmingDelete}
      />
    </div>
  );
}

/** The Safety tab's data: the newest audit rows and the kill switch command. */
/** Newest audit rows the Safety tab shows. */
const BOT_AUDIT_PAGE = 100;

function BotSafetyTab({
  environmentId,
  bot,
  canOperate,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const auditQuery = useEnvironmentQuery(
    botsEnvironment.auditList({ environmentId, input: { botId: bot.id, limit: BOT_AUDIT_PAGE } }),
  );
  const canKill = useAtomValue(botsEnvironment.killSwitch.permissionAtom(environmentId));
  const killSwitch = useAtomCommand(botsEnvironment.killSwitch, {
    label: "bot kill switch",
    reportFailure: false,
  });
  const audit: BotAuditFeed =
    auditQuery.data !== undefined && auditQuery.data !== null
      ? { status: "ready", entries: auditQuery.data.entries, hasMore: auditQuery.data.hasMore }
      : auditQuery.error !== null
        ? { status: "failed", message: auditQuery.error }
        : { status: "loading" };
  return (
    <BotSafetyPanel
      bot={bot}
      canOperate={canOperate && canKill}
      audit={audit}
      killSwitch={async (drill, reason) => {
        const result = await killSwitch({
          environmentId,
          input: { botId: bot.id, reason, ...(drill ? { drill } : {}) },
        });
        auditQuery.refresh();
        return result._tag === "Success"
          ? result.value
          : (botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
      }}
    />
  );
}
