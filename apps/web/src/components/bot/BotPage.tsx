import { useAtomValue } from "@effect/atom-react";
import {
  BOT_SUPERVISION_VIEWS,
  reconcileBotRouterOverviewWithShells,
  summarizeBotSupervisionLanes,
  type BotSupervisionView,
} from "@t3tools/client-runtime/bot-inbox";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  botLaneTargetThreadId,
  DEFAULT_BOT_ICON,
  effectiveBotName,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, ChevronDownIcon, MonitorIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { isElectron } from "../../env";
import {
  getBotHandoffVersion,
  mergeBotHandoffPrompt,
  subscribeBotHandoff,
  takeBotHandoff,
} from "../../lib/botHandoff";
import { prepareBotLedgerSearchPatch } from "../../lib/botLedgerRoute";
import { listBotTargets, resolveBotTarget } from "../../lib/bot";
import { useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import type { BotSearchPatch } from "../../routes/_chat.bot";
import { useQuietThreadShell, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadPopout } from "../../threadPopoutStore";
import ChatView, { type BotDetailsPanelControls } from "../ChatView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { BotLaneView } from "./BotLaneView";
import { BotLedgerView } from "./BotLedgerView";
import type { BotMemoryTab } from "./BotMemoryInstructionsPanel";
import {
  BotMissionFallbackPopover,
  type BotMissionDetailsState,
  type BotMissionDetailsView,
} from "./BotMissionDetailsCard";
import type { BotMissionPanelRuntime, BotMissionPanelTab } from "./BotMissionPanel";
import { BotPetIcon } from "./BotPetIcon";
import {
  BotRouterFallbackHeader,
  BotRouterHeaderAddon,
  BotRouterHeaderTrailing,
} from "./BotRouterHeader";
import { BotSideSheets, type BotSideSheet } from "./BotSideSheets";
import { BotWatchdogPanel } from "./BotWatchdogPanel";
import { BOT_TOPBAR_ROW_CLASS } from "./botTopbar";
import { useBotInboxActions, type BotInboxActions } from "./useBotInboxActions";

export function BotPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const routeEnvironmentId = useSearch({
    from: "/_chat/bot",
    select: (search) => search.env ?? null,
  });
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const serverConfigs = useServerConfigs();

  const botTargets = listBotTargets({ connectedEnvironmentIds, serverConfigs });
  const resolvedTarget = resolveBotTarget({
    connectedEnvironmentIds,
    serverConfigs,
    preferredEnvironmentId: routeEnvironmentId ?? primaryEnvironmentId,
  });

  if (resolvedTarget === null) {
    return (
      <SidebarInset className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <Empty className="flex-1">
          <EmptyHeader className="max-w-md">
            <div className="mb-2 flex justify-center text-muted-foreground">
              <BotPetIcon icon={DEFAULT_BOT_ICON} iconClassName="size-8" />
            </div>
            <EmptyTitle>{gt`Bot is turned off`}</EmptyTitle>
            <EmptyDescription>
              <T>
                Enable Bot in Labs settings to coordinate threads, pull requests, and custom
                workflows from one persistent assistant.
              </T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button render={<Link to="/settings/labs" hash="bot-beta" />} size="sm">
              {gt`Open Labs settings`}
            </Button>
          </EmptyContent>
        </Empty>
      </SidebarInset>
    );
  }

  const targetEnvironmentLabel =
    environments.find((env) => env.environmentId === resolvedTarget.environmentId)?.label ??
    resolvedTarget.environmentId;
  const environmentSelector =
    botTargets.length > 1 ? (
      <Menu>
        <MenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="shrink-0 [-webkit-app-region:no-drag]"
            />
          }
        >
          <MonitorIcon />
          <span className="max-w-32 truncate">{targetEnvironmentLabel}</span>
          <ChevronDownIcon className="text-muted-foreground" />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup value={resolvedTarget.environmentId}>
            {botTargets.map((candidate) => {
              const label =
                environments.find((env) => env.environmentId === candidate.environmentId)?.label ??
                candidate.environmentId;
              return (
                <MenuRadioItem
                  key={candidate.environmentId}
                  value={candidate.environmentId}
                  closeOnClick
                  onClick={() =>
                    void navigate({
                      to: "/bot",
                      search: { env: candidate.environmentId },
                      replace: true,
                    })
                  }
                >
                  {label}
                </MenuRadioItem>
              );
            })}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    ) : null;

  return (
    <BotEnvironmentSession
      key={resolvedTarget.environmentId}
      environmentId={resolvedTarget.environmentId}
      configuredThreadId={resolvedTarget.settings.botThreadId}
      botName={effectiveBotName(resolvedTarget.settings.botName)}
      botIcon={resolvedTarget.settings.botIcon}
      environmentSelector={environmentSelector}
    />
  );
}

function BotEnvironmentSession({
  environmentId,
  configuredThreadId,
  botName,
  botIcon,
  environmentSelector,
}: {
  readonly environmentId: EnvironmentId;
  readonly configuredThreadId: ThreadId | null;
  readonly botName: string;
  readonly botIcon: Parameters<typeof BotPetIcon>[0]["icon"];
  readonly environmentSelector: React.ReactNode;
}) {
  const navigate = useNavigate();
  const navigateBot = useNavigate({ from: "/bot" });
  const search = useSearch({ from: "/_chat/bot" });
  const view = (search.view ?? "router") as BotSupervisionView;
  const updateSearch = (patch: BotSearchPatch) => {
    void navigateBot({
      search: (previous) => {
        const view =
          patch.view !== undefined &&
          (BOT_SUPERVISION_VIEWS as readonly string[]).includes(patch.view)
            ? (patch.view as BotSupervisionView)
            : previous.view;
        return Object.fromEntries(
          Object.entries({ ...previous, ...patch, view }).filter(
            ([, value]) => value !== undefined,
          ),
        ) as typeof previous;
      },
    });
  };
  // The ledger subtabs live in `ledgerTab`; the requirements board's `mode` must not leak into the
  // `/bot` URL and bounce the ledger back to the issues list.
  const updateLedgerSearch = (patch: BotSearchPatch) =>
    updateSearch(prepareBotLedgerSearchPatch(patch));
  const lane = useSearch({
    from: "/_chat/bot",
    select: (search) => search.lane ?? null,
  });
  const overviewQuery = useEnvironmentQuery(
    serverEnvironment.botRouterOverview({ environmentId, input: {} }),
  );
  const threadShells = useQuietThreadShells();
  const reconciledOverview = reconcileBotRouterOverviewWithShells(
    overviewQuery.data,
    environmentId,
    threadShells,
  );
  const lanes = Array.isArray(reconciledOverview?.lanes) ? reconciledOverview.lanes : [];
  const inbox = useBotInboxActions({
    environmentId,
    overview: reconciledOverview,
    onRefresh: () => overviewQuery.refresh(),
  });
  // `lane` may arrive already scoped (`bot:lane:<id>`) from a deep link; normalize before matching.
  const normalizedLane = lane !== null ? (botLaneTargetThreadId(lane) ?? lane) : null;

  const go = (next: { view: BotSupervisionView; lane?: ThreadId | null }) => {
    void navigate({
      to: "/bot",
      search: {
        env: environmentId,
        view: next.view,
        ...(next.lane !== null && next.lane !== undefined ? { lane: next.lane } : {}),
      },
    });
  };
  const openLaneByThreadId = (laneThreadId: ThreadId) => {
    const matched = lanes.find(
      (candidate) => String(candidate.laneThreadId) === String(laneThreadId),
    );
    go({
      view: "lanes",
      lane: matched?.targetThreadId ?? botLaneTargetThreadId(laneThreadId) ?? laneThreadId,
    });
  };

  const laneInList =
    normalizedLane !== null &&
    lanes.some((candidate) => String(candidate.targetThreadId) === String(normalizedLane));
  // Keep a requested lane while the overview is still loading; afterward drop a lane that no longer
  // exists (unsupervised or deleted) instead of rendering a lane that can only fail to start.
  const routeLaneTarget =
    reconciledOverview === null
      ? normalizedLane
      : laneInList
        ? normalizedLane
        : (lanes[0]?.targetThreadId ?? null);

  if (view === "ledger") {
    return (
      <BotWorkspaceShell>
        <BotLedgerView
          environmentId={environmentId}
          search={search}
          updateSearch={updateLedgerSearch}
          onBack={() => go({ view: "router" })}
        />
      </BotWorkspaceShell>
    );
  }

  if (view === "watchdog") {
    return (
      <BotWorkspaceShell>
        <BotWatchdogPanel
          environmentId={environmentId}
          onBack={() => go({ view: "router" })}
          onMutated={() => overviewQuery.refresh()}
        />
      </BotWorkspaceShell>
    );
  }

  if (view === "lanes" && routeLaneTarget !== null) {
    return (
      <BotWorkspaceShell>
        <BotLaneView
          key={`${environmentId}:${routeLaneTarget}`}
          environmentId={environmentId}
          targetThreadId={routeLaneTarget}
          laneExists={
            lanes.find((candidate) => candidate.targetThreadId === routeLaneTarget)?.laneExists ===
            true
          }
          lanes={lanes}
          onSwitchLane={(targetThreadId) => go({ view: "lanes", lane: targetThreadId })}
          onBack={() => go({ view: "router" })}
          onOverviewChanged={() => overviewQuery.refresh()}
        />
      </BotWorkspaceShell>
    );
  }

  if (view === "lanes") {
    return (
      <BotWorkspaceShell>
        <BotLanesEmpty botName={botName} onGoRouter={() => go({ view: "router" })} />
      </BotWorkspaceShell>
    );
  }

  return (
    <BotWorkspaceShell>
      <BotRouterView
        environmentId={environmentId}
        configuredThreadId={configuredThreadId}
        botName={botName}
        botIcon={botIcon}
        environmentSelector={environmentSelector}
        overview={reconciledOverview}
        overviewLoading={overviewQuery.isPending}
        overviewError={overviewQuery.error}
        onRetryOverview={() => overviewQuery.refresh()}
        inbox={inbox}
        lanes={lanes}
        onOpenLane={openLaneByThreadId}
        onOpenLedger={() => go({ view: "ledger" })}
      />
    </BotWorkspaceShell>
  );
}

function BotWorkspaceShell({ children }: { readonly children: React.ReactNode }) {
  return (
    <SidebarInset className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{children}</div>
    </SidebarInset>
  );
}

function BotLanesEmpty({
  botName,
  onGoRouter,
}: {
  readonly botName: string;
  readonly onGoRouter: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className={cn(BOT_TOPBAR_ROW_CLASS, "border-b border-border/60")}>
        <Button size="xs" variant="ghost" onClick={onGoRouter}>
          <ArrowLeftIcon aria-hidden strokeWidth={1.5} />
          {gt`Back`}
        </Button>
      </header>
      <div className="flex flex-1 items-center justify-center px-6">
        <Empty className="max-w-md">
          <EmptyHeader>
            <EmptyTitle>{gt`No active supervision sessions`}</EmptyTitle>
            <EmptyDescription>
              {gt`Supervision sessions appear here once ${{ name: botName }} supervises an active thread.`}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" variant="ghost" onClick={onGoRouter}>
              {gt`Back to ${{ name: botName }}`}
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    </div>
  );
}

function BotRouterView({
  environmentId,
  configuredThreadId,
  botName,
  botIcon,
  environmentSelector,
  overview,
  overviewLoading,
  overviewError,
  onRetryOverview,
  inbox,
  lanes,
  onOpenLane,
  onOpenLedger,
}: {
  readonly environmentId: EnvironmentId;
  readonly configuredThreadId: ThreadId | null;
  readonly botName: string;
  readonly botIcon: Parameters<typeof BotPetIcon>[0]["icon"];
  readonly environmentSelector: React.ReactNode;
  readonly overview: BotRouterOverviewSnapshot | null;
  readonly overviewLoading: boolean;
  readonly overviewError: string | null;
  readonly onRetryOverview: () => void;
  readonly inbox: BotInboxActions;
  readonly lanes: ReadonlyArray<BotSupervisionLaneSummary>;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
  readonly onOpenLedger: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const canEnsureBot = useAtomValue(serverEnvironment.ensureBot.permissionAtom(environmentId));
  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });
  const [ensuredState, setEnsuredState] = useState<{
    readonly forConfiguredId: ThreadId | null;
    readonly threadId: ThreadId;
  } | null>(null);
  const [failedAttempt, setFailedAttempt] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [detailsView, setDetailsView] = useState<BotMissionDetailsView>("mission");
  const [missionTab, setMissionTab] = useState<BotMissionPanelTab>("queue");
  const [memoryTab, setMemoryTab] = useState<BotMemoryTab>("memory");
  const [missionPanelOpen, setMissionPanelOpen] = useState(() =>
    typeof window === "undefined" ? true : !window.matchMedia("(max-width: 767px)").matches,
  );
  const [sideSheet, setSideSheet] = useState<BotSideSheet | null>(null);
  const [fallbackDetailsOpen, setFallbackDetailsOpen] = useState(false);
  const fallbackHeaderRef = useRef<HTMLElement | null>(null);
  const ensuredAttemptKeyRef = useRef<string | null>(null);

  // A just-ensured thread must win over the configured id until the settings stream catches up,
  // but only for the configured id it was ensured against.
  const effectiveEnsuredId =
    ensuredState !== null && ensuredState.forConfiguredId === configuredThreadId
      ? ensuredState.threadId
      : null;
  const activeThreadId = effectiveEnsuredId ?? configuredThreadId;
  const activeThreadRef =
    activeThreadId !== null ? scopeThreadRef(environmentId, activeThreadId) : null;
  const activeThreadShell = useQuietThreadShell(activeThreadRef);
  const poppedOut = useThreadPopout(activeThreadRef) !== undefined;
  // A missing shell covers deleted threads, cold starts and a bounded shell window; once ensureBot
  // confirms the thread for this configured id, ChatView can hydrate from projection without a shell.
  const shellBlocked =
    activeThreadShell !== null &&
    (activeThreadShell.archivedAt !== null || activeThreadShell.settledOverride === "settled");
  const needsEnsure =
    activeThreadId === null ||
    shellBlocked ||
    (activeThreadShell === null && effectiveEnsuredId === null);
  const attemptKey = `${environmentId}:${configuredThreadId ?? "none"}:${retryCount}`;
  const errorMessage = failedAttempt?.key === attemptKey ? failedAttempt.message : null;

  useOpenThreadFamily(activeThreadRef, activeThreadRef !== null && activeThreadShell === null);

  // A hand-off clicked before the Bot thread existed waits here until the thread is ready. The
  // version subscription also drains one queued while this page stays mounted on `view=router`.
  const readyThreadId = !needsEnsure ? activeThreadId : null;
  const handoffVersion = useSyncExternalStore(
    subscribeBotHandoff,
    getBotHandoffVersion,
    getBotHandoffVersion,
  );
  const drainedHandoffVersionRef = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drains a one-shot hand-off into the composer once the Bot thread exists
  useEffect(() => {
    if (readyThreadId === null || handoffVersion === drainedHandoffVersionRef.current) return;
    drainedHandoffVersionRef.current = handoffVersion;
    const pending = takeBotHandoff(environmentId);
    if (pending === null) return;
    const store = useComposerDraftStore.getState();
    const target = scopeThreadRef(environmentId, readyThreadId);
    // Never clobber something the reader was already composing: append the hand-off instead.
    store.setPrompt(target, mergeBotHandoffPrompt(store.getComposerDraft(target)?.prompt, pending));
  }, [environmentId, handoffVersion, readyThreadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures the environment's Bot thread exists on mount or retry when none is active
  useEffect(() => {
    if (!needsEnsure || !canEnsureBot) return;
    if (ensuredAttemptKeyRef.current === attemptKey) return;
    ensuredAttemptKeyRef.current = attemptKey;
    let cancelled = false;
    void ensureBot({ environmentId, input: {} }).then((result) => {
      if (cancelled) return;
      if (result._tag === "Success") {
        setEnsuredState({ forConfiguredId: configuredThreadId, threadId: result.value.threadId });
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setFailedAttempt({
          key: attemptKey,
          message: thrownErrorMessage(error, m) ?? gt`Could not open ${{ name: botName }}.`,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    attemptKey,
    botName,
    canEnsureBot,
    configuredThreadId,
    ensureBot,
    environmentId,
    gt,
    m,
    needsEnsure,
  ]);

  const laneSummary = summarizeBotSupervisionLanes(lanes);
  const pendingCount = inbox.buckets.needsYou.length;
  const fallbackControls: BotDetailsPanelControls = {
    open: fallbackDetailsOpen,
    presentation: "popover",
    setOpen: setFallbackDetailsOpen,
  };
  const openMissionPanel = (tab: BotMissionPanelTab) => {
    setMissionTab(tab);
    setMissionPanelOpen(true);
  };
  const openFallbackMissionPanel = (tab: BotMissionPanelTab, controls: BotDetailsPanelControls) => {
    setDetailsView("mission");
    setMissionTab(tab);
    controls.setOpen(true);
  };
  const openMemoryPanel = (controls: BotDetailsPanelControls) => {
    if (controls.open && detailsView === "memory") {
      controls.setOpen(false);
      return;
    }
    setDetailsView("memory");
    controls.setOpen(true);
  };
  const toggleSideSheet = (sheet: BotSideSheet) => {
    setSideSheet((current) => (current === sheet ? null : sheet));
  };
  const headerAddonFor = (onOpenMissionPanel: (tab: BotMissionPanelTab) => void) => (
    <BotRouterHeaderAddon
      pendingCount={pendingCount}
      runningCount={laneSummary.runningCount}
      supervisedCount={laneSummary.total}
      hasDanger={inbox.badge.danger || laneSummary.failedCount > 0}
      environmentSelector={environmentSelector}
      onOpenMissionPanel={onOpenMissionPanel}
    />
  );
  const fallbackTrailing = (
    <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
      <BotRouterHeaderTrailing
        memoryActive={fallbackDetailsOpen && detailsView === "memory"}
        onOpenMemory={() => openMemoryPanel(fallbackControls)}
        settingsActive={sideSheet === "settings"}
        onOpenSettings={() => toggleSideSheet("settings")}
        missionPanelOpen={fallbackDetailsOpen && detailsView === "mission"}
        pendingCount={pendingCount}
        hasDanger={inbox.badge.danger}
        onToggleMissionPanel={() => {
          setDetailsView("mission");
          setFallbackDetailsOpen((open) => !open);
        }}
      />
    </div>
  );
  const readyTrailing = (
    <BotRouterHeaderTrailing
      memoryActive={sideSheet === "memory"}
      onOpenMemory={() => toggleSideSheet("memory")}
      settingsActive={sideSheet === "settings"}
      onOpenSettings={() => toggleSideSheet("settings")}
      missionPanelOpen={missionPanelOpen}
      pendingCount={pendingCount}
      hasDanger={inbox.badge.danger}
      onToggleMissionPanel={() => setMissionPanelOpen((open) => !open)}
    />
  );
  const missionPanelRuntime: BotMissionPanelRuntime = {
    botName,
    botIcon,
    overview,
    overviewLoading,
    overviewError,
    onRetryOverview,
    inbox,
    lanes,
    onOpenLane,
    onOpenLedger,
  };
  const missionDetails: BotMissionDetailsState = {
    runtime: missionPanelRuntime,
    view: detailsView,
    open: missionPanelOpen,
    onOpenChange: setMissionPanelOpen,
    missionTab,
    memoryTab,
    onViewChange: setDetailsView,
    onMissionTabChange: setMissionTab,
    onMemoryTabChange: setMemoryTab,
  };
  const showingFallback = readyThreadId === null || (poppedOut && activeThreadRef !== null);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {readyThreadId !== null && poppedOut && activeThreadRef !== null ? (
          <>
            <BotRouterFallbackHeader
              headerRef={fallbackHeaderRef}
              botName={botName}
              botIcon={botIcon}
              addon={headerAddonFor((tab) => openFallbackMissionPanel(tab, fallbackControls))}
              trailing={fallbackTrailing}
            />
            <PoppedOutThreadState threadRef={activeThreadRef} />
          </>
        ) : readyThreadId !== null ? (
          <ChatView
            key={`bot:${environmentId}:${readyThreadId}`}
            environmentId={environmentId}
            threadId={readyThreadId}
            routeKind="server"
            botPage
            hideLegacyBotDetails
            botHeaderAddon={headerAddonFor(openMissionPanel)}
            botHeaderTrailing={readyTrailing}
            botMissionDetails={missionDetails}
          />
        ) : (
          <>
            <BotRouterFallbackHeader
              headerRef={fallbackHeaderRef}
              botName={botName}
              botIcon={botIcon}
              addon={headerAddonFor((tab) => openFallbackMissionPanel(tab, fallbackControls))}
              trailing={fallbackTrailing}
            />
            <Empty className="flex-1">
              <EmptyHeader className="max-w-md">
                {errorMessage !== null ? (
                  <>
                    <EmptyTitle>{gt`Could not open ${{ name: botName }}`}</EmptyTitle>
                    <EmptyDescription>{errorMessage}</EmptyDescription>
                  </>
                ) : !canEnsureBot ? (
                  <>
                    <EmptyTitle>{gt`${{ name: botName }} is unavailable`}</EmptyTitle>
                    <EmptyDescription>
                      {gt`This connection does not have permission to start ${{ name: botName }} on this environment.`}
                    </EmptyDescription>
                  </>
                ) : (
                  <>
                    <div className="mb-2 flex justify-center">
                      <Spinner />
                    </div>
                    <EmptyTitle>{gt`Starting ${{ name: botName }}…`}</EmptyTitle>
                    <EmptyDescription>
                      {gt`Preparing your assistant workspace and thread.`}
                    </EmptyDescription>
                  </>
                )}
              </EmptyHeader>
              {errorMessage !== null ? (
                <EmptyContent>
                  <Button size="sm" onClick={() => setRetryCount((count) => count + 1)}>
                    {gt`Try again`}
                  </Button>
                </EmptyContent>
              ) : null}
            </Empty>
          </>
        )}
        {showingFallback ? (
          <BotMissionFallbackPopover
            environmentId={environmentId}
            anchor={fallbackHeaderRef}
            open={fallbackDetailsOpen}
            onOpenChange={setFallbackDetailsOpen}
            details={missionDetails}
            onHandoffStarted={() => setFallbackDetailsOpen(false)}
          />
        ) : null}
      </div>
      <BotSideSheets
        environmentId={environmentId}
        botName={botName}
        botIcon={botIcon}
        open={sideSheet}
        onOpenChange={setSideSheet}
        memoryTab={memoryTab}
        onMemoryTabChange={setMemoryTab}
      />
    </div>
  );
}
