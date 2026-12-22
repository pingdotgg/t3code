import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { presentPendingBackgroundWork } from "@t3tools/client-runtime/state/thread-execution";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  effectiveBotName,
  type BotSupervisionLaneSummary,
  type BotWatchdogHealthStatus,
  type EnvironmentId,
  type OrchestrationV2PendingBackgroundTask,
  type ThreadId,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import {
  ChevronDownIcon,
  CircleDashedIcon,
  EyeIcon,
  EyeOffIcon,
  LayersIcon,
  MessageSquareIcon,
  PlusIcon,
  ShieldAlertIcon,
  TerminalIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { useUiTranslation } from "../../hooks/useUiTranslation";
import { buildBotSupervisionPatch, selectBotSupervisedThreads } from "../../lib/bot";
import { tickTextContent } from "../../lib/tickTextContent";
import { cn } from "../../lib/utils";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  hasInstanceBadge,
} from "../../providerInstances";
import {
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProjectLabel } from "../ProjectLabel";
import {
  BackgroundWorkDetailsPanel,
  BackgroundWorkDetailsTrigger,
} from "../chat/BackgroundWorkDetails";
import { ThreadNowDisclosureProvider } from "../chat/ThreadNow";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import {
  ThreadRelationshipIcon,
  threadRelationshipStatusLabel,
} from "../chat/ThreadRelationshipIcon";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { BotPetIcon } from "./BotPetIcon";
import {
  countOpenCircuits,
  countWatchdogAttention,
  formatRecoveryCount,
  watchdogTone,
  withBotTarget,
  type WatchdogTone,
} from "./botSuperAgent.logic";

const TONE_DOT: Readonly<Record<WatchdogTone, string>> = {
  healthy: "bg-muted-foreground/50",
  muted: "bg-muted-foreground/30",
  attention: "bg-warning-foreground",
  danger: "bg-destructive",
};

const HEALTH_LABELS: Readonly<Record<BotWatchdogHealthStatus, string | Msg>> = {
  healthy: msg`Healthy`,
  awaiting_input: msg`Awaiting input`,
  degraded: msg`Degraded`,
  stalled: msg`Stalled`,
  awaiting_confirmation: msg`Needs confirmation`,
  circuit_open: msg`Auto-retry paused`,
  muted: msg({ context: "watchdog target muted state" })`Muted`,
};

const INITIAL_VISIBLE_COUNT = 6;
const PAGE_INCREMENT = 12;

function supervisedThreadStatus(
  thread: EnvironmentThreadShell,
): "attention" | "running" | "failed" | "idle" {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return "attention";
  if (isThreadWorking(thread)) return "running";
  if (thread.source.status === "failed") return "failed";
  return "idle";
}

function SupervisedThreadsList(props: {
  readonly ariaLabel: string;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly leading?: React.ReactNode;
  readonly renderRow: (thread: EnvironmentThreadShell) => React.ReactNode;
}) {
  const gt = useGT();
  const listRef = useRef<HTMLUListElement>(null);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_COUNT);
  const visibleThreads = props.threads.slice(0, visibleCount);
  const hiddenCount = props.threads.length - visibleThreads.length;

  const showMore = () => {
    const exhausting = hiddenCount <= PAGE_INCREMENT;
    setVisibleCount((count) => count + PAGE_INCREMENT);
    if (exhausting) listRef.current?.focus({ preventScroll: true });
  };

  return (
    <>
      <ul
        ref={listRef}
        tabIndex={-1}
        aria-label={props.ariaLabel}
        className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        {props.leading}
        {visibleThreads.map((thread) => props.renderRow(thread))}
      </ul>
      {hiddenCount > 0 ? (
        <button
          type="button"
          onClick={showMore}
          className={`flex h-8 w-full cursor-pointer items-center rounded-lg ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS} text-sm font-medium text-muted-foreground/70 hover:bg-black/[0.055] hover:text-foreground/80 dark:hover:bg-white/[0.075]`}
        >
          <PlusIcon aria-hidden className="size-4 shrink-0" />
          {gt`Show ${{ count: Math.min(hiddenCount, PAGE_INCREMENT) }} more`}
        </button>
      ) : null}
    </>
  );
}

export interface BotPanelBackgroundWork {
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly stopDisabled: boolean;
  readonly stopping: boolean;
  readonly onStop: () => Promise<void>;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
}

function BotBackgroundWorkCard({
  environmentId,
  work,
}: {
  readonly environmentId: EnvironmentId;
  readonly work: BotPanelBackgroundWork;
}) {
  const gt = useGT();
  const m = useMessages();
  const t = useUiTranslation();
  const presentation = presentPendingBackgroundWork(work.tasks, t);
  if (presentation === null) return null;

  const rows = presentation.items.map((task) => {
    const itemKey =
      work.tasks.find((pending) => pending.taskId === task.taskId)?.nativeItemId ?? task.taskId;
    const item = work.turnItems.findLast(
      (candidate) => (candidate.nativeItemRef?.nativeId || candidate.id) === itemKey,
    );
    return {
      task,
      startedAtMs: item?.startedAt ? DateTime.toEpochMillis(item.startedAt) : null,
    };
  });
  const [only] = rows.length === 1 ? rows : [];
  const allCommands = rows.every((row) => row.task.kind !== "subagent");
  const startedAtMs = only?.startedAtMs ?? null;
  const heading = only?.task.label ?? presentation.title;

  return (
    <ThreadNowDisclosureProvider>
      <div
        data-bot-background-work-card
        className="mx-1.5 mb-1.5 flex flex-col gap-1.5 rounded-lg border border-info/25 bg-info/8 px-2.5 py-2"
      >
        <div className="flex items-start gap-2">
          <span
            aria-hidden
            className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center text-info-foreground"
          >
            {allCommands ? (
              <TerminalIcon className="size-3.5" />
            ) : (
              <CircleDashedIcon className="size-3.5" />
            )}
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span
              data-privacy="title"
              className="min-w-0 truncate text-xs font-medium text-foreground"
            >
              {heading}
            </span>
            <div className="flex min-w-0 items-center justify-between gap-2 text-2xs text-muted-foreground">
              <span className="flex min-w-0 items-center gap-1 truncate tabular-nums">
                <span>{presentation.waiting ? gt`Waiting` : gt`Running`}</span>
                {startedAtMs !== null ? (
                  <>
                    <span aria-hidden>·</span>
                    <span
                      ref={tickTextContent(
                        (nowMs) => formatDuration(Math.max(1_000, nowMs - startedAtMs), m),
                        true,
                      )}
                    />
                  </>
                ) : null}
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <BackgroundWorkDetailsTrigger
                  environmentId={environmentId}
                  threadId={work.threadId}
                  tasks={work.tasks}
                  turnItems={work.turnItems}
                  lineLabel={only?.task.label}
                />
                <InlineButton disabled={work.stopDisabled} onClick={() => void work.onStop()}>
                  {work.stopping ? gt`Stopping...` : gt`Stop`}
                </InlineButton>
              </span>
            </div>
          </div>
        </div>
        <BackgroundWorkDetailsPanel
          environmentId={environmentId}
          threadId={work.threadId}
          tasks={work.tasks}
          turnItems={work.turnItems}
          onOpenThread={work.onOpenThread}
          lineLabel={only?.task.label}
        />
      </div>
    </ThreadNowDisclosureProvider>
  );
}

export function BotSupervisedThreadsPanel({
  environmentId,
  lanes,
  backgroundWork,
}: {
  readonly environmentId: EnvironmentId;
  readonly lanes?: ReadonlyArray<BotSupervisionLaneSummary> | undefined;
  readonly backgroundWork?: BotPanelBackgroundWork | null | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const serverConfig = useServerConfigs().get(environmentId);
  const settings = serverConfig?.settings;
  const threads = useQuietThreadShells();
  const projects = useProjects();
  const delegatedUnderParent = useDelegatedUnderParent();
  const providersByEnvironment = useEnvironmentProviders();
  const canManage = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const [busyThreadId, setBusyThreadId] = useState<ThreadId | null>(null);
  const [pausedExpanded, setPausedExpanded] = useState(false);
  const watchdogQuery = useEnvironmentQuery(
    serverEnvironment.botWatchdogSnapshot({ environmentId, input: {} }),
  );
  const overviewQuery = useEnvironmentQuery(
    lanes === undefined ? serverEnvironment.botRouterOverview({ environmentId, input: {} }) : null,
  );
  const resolvedLanes =
    lanes ?? (Array.isArray(overviewQuery.data?.lanes) ? overviewQuery.data.lanes : []);
  const watchdogTargets = watchdogQuery.data?.targets ?? [];
  const botTarget = watchdogQuery.data?.botTarget ?? null;
  const allWatchdogTargets = withBotTarget(botTarget, watchdogTargets);
  const attentionCount = countWatchdogAttention(allWatchdogTargets);
  const openCircuits = countOpenCircuits(allWatchdogTargets);
  const watchdogByThread = new Map(
    watchdogTargets.map((target) => [String(target.threadId), target]),
  );
  const laneByTarget = new Map(resolvedLanes.map((lane) => [String(lane.targetThreadId), lane]));

  if (settings === undefined) return null;

  const botName = effectiveBotName(settings.botName);
  const { supervised, paused } = selectBotSupervisedThreads({
    environmentId,
    settings,
    threads,
    delegatedUnderParent,
  });
  const providers = providersByEnvironment.get(environmentId);
  const derivedProviderEntries = deriveProviderInstanceEntries(providers ?? []);
  const providerEntries = applyProviderInstanceSettings(derivedProviderEntries, settings, null);
  const anyInstanceBadge = hasInstanceBadge(providerEntries);
  const projectsById = new Map(
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project]),
  );

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  const openLane = (threadId: ThreadId) => {
    void navigate({ to: "/bot", search: { env: environmentId, view: "lanes", lane: threadId } });
  };

  const openWatchdog = () => {
    void navigate({ to: "/bot", search: { env: environmentId, view: "watchdog" } });
  };
  const backgroundWorkCount = backgroundWork?.tasks.length ?? 0;
  const supervisedCount = supervised.length + (botTarget !== null ? 1 : 0) + backgroundWorkCount;

  const toggleSupervision = async (threadId: ThreadId, action: "pause" | "resume") => {
    if (!canManage || busyThreadId !== null) return;
    setBusyThreadId(threadId);
    const result = await updateSettings({
      environmentId,
      input: {
        patch: buildBotSupervisionPatch(settings, threadId, action),
      },
    });
    setBusyThreadId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to update ${{ name: botName }} supervision`,
          description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
        }),
      );
    }
  };

  const renderRow = (thread: EnvironmentThreadShell, action: "pause" | "resume") => {
    const provider = providers?.find(
      (candidate) => candidate.instanceId === thread.providerInstanceId,
    );
    const status = supervisedThreadStatus(thread);
    const statusLabel = threadRelationshipStatusLabel(status, m);
    const project = projectsById.get(thread.projectId);
    const isBusy = busyThreadId === thread.id;
    const lane = laneByTarget.get(String(thread.id));
    const laneExists = lane?.laneExists === true;
    const watchdogTarget =
      watchdogByThread.get(String(thread.id)) ??
      (lane !== undefined ? watchdogByThread.get(String(lane.laneThreadId)) : undefined);
    const tone = watchdogTarget !== undefined ? watchdogTone(watchdogTarget.healthStatus) : null;
    const bypassedCount = lane?.bypassedEventCount ?? 0;
    const actionLabel =
      action === "pause"
        ? gt`Pause ${{ name: botName }} supervision`
        : gt`Resume ${{ name: botName }} supervision`;
    const trailingVisibilityClass = canManage
      ? "transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 pointer-coarse:opacity-0 [@media(hover:none)]:opacity-0"
      : "";

    return (
      <li key={thread.id} className="group relative flex h-8 items-center rounded-lg">
        <Tooltip>
          <TooltipTrigger
            delay={200}
            render={
              <ThreadDetailsControl
                size="sm"
                variant="ghost"
                part="row"
                aria-label={`${thread.title} ${statusLabel}`}
                onClick={() => openThread(thread.id)}
              />
            }
          >
            <ThreadRelationshipIcon
              driver={provider?.driver}
              provider={provider}
              providerEntries={providerEntries}
              anyInstanceBadge={anyInstanceBadge}
              status={status}
              fallbackIcon={MessageSquareIcon}
            />
            <span
              data-privacy="title"
              className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}
            >
              {thread.title}
            </span>
            <span
              className={cn(
                "shrink-0 text-2xs",
                status === "attention"
                  ? "text-warning-foreground"
                  : status === "failed"
                    ? "text-destructive"
                    : "text-muted-foreground",
                trailingVisibilityClass,
              )}
            >
              {statusLabel}
            </span>
            {tone !== null ? (
              <span
                data-bot-watchdog-status
                className={cn(
                  "flex shrink-0 items-center gap-1 text-2xs tabular-nums text-muted-foreground",
                  trailingVisibilityClass,
                )}
              >
                <span
                  aria-hidden
                  className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[tone])}
                />
                {bypassedCount > 0 ? bypassedCount : null}
              </span>
            ) : null}
          </TooltipTrigger>
          <TooltipPopup side="left" className="max-w-72">
            <span data-privacy="title" className="block font-medium">
              {thread.title}
            </span>
            {project || thread.branch ? (
              <span className="block text-muted-foreground">
                {project ? <ProjectLabel name={project.title} project={project} /> : null}
                {project && thread.branch ? " · " : null}
                {thread.branch ? <span>{thread.branch}</span> : null}
              </span>
            ) : null}
            <span className="block text-muted-foreground">{gt`Open thread`}</span>
          </TooltipPopup>
        </Tooltip>
        {canManage ? (
          <div className="pointer-events-none absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
            {laneExists ? (
              <SharedTooltipTrigger
                label={gt`Open supervision lane`}
                side="left"
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    aria-label={gt`Open supervision lane`}
                    onClick={() => openLane(thread.id)}
                  >
                    <LayersIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                  </ThreadDetailsControl>
                }
              />
            ) : null}
            <SharedTooltipTrigger
              label={actionLabel}
              side="left"
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label={actionLabel}
                  disabled={busyThreadId !== null}
                  onClick={() => void toggleSupervision(thread.id, action)}
                >
                  {isBusy ? (
                    <Spinner size="xs" />
                  ) : action === "pause" ? (
                    <EyeOffIcon className="size-3.5" aria-hidden />
                  ) : (
                    <EyeIcon className="size-3.5" aria-hidden />
                  )}
                </ThreadDetailsControl>
              }
            />
          </div>
        ) : null}
      </li>
    );
  };

  const botRow =
    botTarget === null ? null : (
      <li className="group relative flex h-8 items-center rounded-lg">
        <Tooltip>
          <TooltipTrigger
            delay={200}
            render={
              <ThreadDetailsControl
                size="sm"
                variant="ghost"
                part="row"
                aria-label={`${botName} ${m(HEALTH_LABELS[botTarget.healthStatus])}`}
                onClick={openWatchdog}
              />
            }
          >
            <span className="flex size-4 shrink-0 items-center justify-center">
              <BotPetIcon icon={settings.botIcon} />
            </span>
            <span
              data-privacy="title"
              className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}
            >
              {botName}
            </span>
            <span className="flex shrink-0 items-center gap-1 text-2xs tabular-nums text-muted-foreground">
              <span>{m(HEALTH_LABELS[botTarget.healthStatus])}</span>
              <span>
                {formatRecoveryCount(botTarget.recoveryCount, botTarget.maxRecoveryAttempts)}
              </span>
              <span
                aria-hidden
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  TONE_DOT[watchdogTone(botTarget.healthStatus)],
                )}
              />
            </span>
          </TooltipTrigger>
          <TooltipPopup side="left" className="max-w-72">
            <span data-privacy="title" className="block font-medium">
              {botName}
            </span>
            <span className="block text-muted-foreground">
              {gt`${{ name: botName }} self-check`}
            </span>
            <span className="block text-muted-foreground">{gt`Watchdog`}</span>
          </TooltipPopup>
        </Tooltip>
      </li>
    );

  return (
    <TooltipProvider>
      <ThreadDetailsSection
        headingId="bot-details-supervised-threads-heading"
        title={gt`Supervised threads`}
        data-bot-supervised-threads-panel
        actions={
          <div className="flex items-center gap-2">
            {supervisedCount > 0 ? (
              <span className="text-2xs font-medium tabular-nums text-muted-foreground">
                {supervisedCount}
              </span>
            ) : null}
            <SharedTooltipTrigger
              label={gt`Watchdog`}
              side="left"
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label={gt`Watchdog`}
                  onClick={openWatchdog}
                >
                  <span className="relative flex items-center justify-center">
                    <ShieldAlertIcon
                      className={cn(
                        "size-3.5",
                        openCircuits > 0
                          ? "text-destructive-foreground"
                          : attentionCount > 0
                            ? "text-warning-foreground"
                            : "text-muted-foreground",
                      )}
                      aria-hidden
                      strokeWidth={1.5}
                    />
                    {openCircuits > 0 || attentionCount > 0 ? (
                      <span
                        aria-hidden
                        className={cn(
                          "absolute -right-0.5 -top-0.5 size-1.5 rounded-full",
                          openCircuits > 0 ? "bg-destructive" : "bg-warning-foreground",
                        )}
                      />
                    ) : null}
                  </span>
                </ThreadDetailsControl>
              }
            />
          </div>
        }
      >
        {backgroundWork !== undefined &&
        backgroundWork !== null &&
        backgroundWork.tasks.length > 0 ? (
          <BotBackgroundWorkCard environmentId={environmentId} work={backgroundWork} />
        ) : null}
        {botRow !== null || supervised.length > 0 ? (
          <SupervisedThreadsList
            ariaLabel={gt`Supervised threads`}
            threads={supervised}
            leading={botRow}
            renderRow={(thread) => renderRow(thread, "pause")}
          />
        ) : null}
        {supervised.length === 0 && backgroundWorkCount === 0 ? (
          <p className="px-2.5 py-1 text-xs text-muted-foreground">
            {settings.botGlobalSupervision
              ? gt`No active threads to supervise.`
              : gt`No supervised threads yet. Mention @${{ name: botName }} in a thread to supervise it.`}
          </p>
        ) : null}
        {paused.length > 0 ? (
          <div>
            <ThreadDetailsControl
              aria-expanded={pausedExpanded}
              onClick={() => setPausedExpanded((value) => !value)}
            >
              <EyeOffIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}>
                {gt({ context: "paused supervised threads group" })`Paused`}
              </span>
              {pausedExpanded ? null : (
                <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
                  {paused.length}
                </span>
              )}
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                  "transition-transform",
                  !pausedExpanded && "-rotate-90",
                )}
              />
            </ThreadDetailsControl>
            {pausedExpanded ? (
              <SupervisedThreadsList
                ariaLabel={gt`Paused threads`}
                threads={paused}
                renderRow={(thread) => renderRow(thread, "resume")}
              />
            ) : null}
          </div>
        ) : null}
      </ThreadDetailsSection>
    </TooltipProvider>
  );
}
