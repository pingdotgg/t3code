import { useAtomValue } from "@effect/atom-react";
import {
  buildBotMissionFleet,
  countOpenCircuits,
  countWatchdogAttention,
  formatRecoveryCount,
  isBotSupervisionEligible,
  isThreadSupervisedByBot,
  watchdogTone,
  withBotTarget,
  type BotMissionFleetModel,
  type BotMissionFleetRow,
  type BotMissionFleetRowStatus,
  type WatchdogTone,
} from "@t3tools/client-runtime/bot";
import {
  BOT_ROUTER_INBOX_KIND_LABELS,
  canDismissBotRouterInboxItem,
  formatBotInboxSummary,
  formatDeliveryPullRequestShortRef,
  formatIssueTrackerLabel,
  type BotRouterUpdateGroup,
} from "@t3tools/client-runtime/bot-inbox";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  botLaneTargetThreadId,
  CommandId,
  type BotIconId,
  type BotRouterInboxItem,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type BotWatchdogHealthStatus,
  type BotWatchdogSnapshot,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  type ThreadPullRequestLink,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, useGT, useMessages, type Msg } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  EllipsisIcon,
  InboxIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { filterNonBotProjects } from "../../lib/bot";
import { buildBotWorkItemPrompt, queueBotHandoff } from "../../lib/botHandoff";
import { updateBotSupervision } from "../../lib/botSupervisionUpdates";
import { cn, randomUUID } from "../../lib/utils";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { contractLinePreview, parseLaneContract } from "./botSuperAgent.logic";
import type { BotInboxActions } from "./useBotInboxActions";

export type BotMissionPanelTab = "queue" | "fleet";

export interface BotMissionPanelRuntime {
  readonly botName: string;
  readonly botIcon?: BotIconId | null | undefined;
  readonly overview: BotRouterOverviewSnapshot | null;
  readonly overviewLoading: boolean;
  readonly overviewError: string | null;
  readonly onRetryOverview: () => void;
  readonly inbox: BotInboxActions;
  readonly lanes: ReadonlyArray<BotSupervisionLaneSummary>;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
  readonly onOpenLedger: () => void;
}

export interface BotMissionPanelProps extends BotMissionPanelRuntime {
  readonly environmentId: EnvironmentId;
  readonly activeTab?: BotMissionPanelTab | undefined;
  readonly onTabChange?: ((tab: BotMissionPanelTab) => void) | undefined;
  readonly onHandoffStarted?: (() => void) | undefined;
  readonly showQueue?: boolean | undefined;
  readonly showFleet?: boolean | undefined;
  readonly bordered?: boolean | undefined;
}

interface MissionProject {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly title: string;
}

interface MissionTodoProject {
  readonly id: ProjectId;
  readonly title: string;
}

const EMPTY_WORK_ITEMS: readonly WorkItemSummary[] = [];
const EMPTY_FLEET: BotMissionFleetModel = {
  activeRows: [],
  pausedRows: [],
  unlinkedDeliveries: [],
  todos: [],
  summary: { total: 0, running: 0, attention: 0, danger: 0, muted: 0 },
};

const WATCHDOG_HEALTH_LABELS: Readonly<Record<BotWatchdogHealthStatus, string | Msg>> = {
  healthy: msg`Healthy`,
  awaiting_input: msg`Awaiting input`,
  degraded: msg`Degraded`,
  stalled: msg`Stalled`,
  awaiting_confirmation: msg`Needs confirmation`,
  circuit_open: msg`Auto-retry paused`,
  muted: msg({ context: "watchdog target muted state" })`Muted`,
};

const FLEET_STATUS_DOT: Readonly<Record<BotMissionFleetRowStatus, string>> = {
  danger: "bg-destructive",
  attention: "bg-warning",
  running: "bg-success",
  ready: "bg-muted-foreground/50",
  muted: "bg-muted-foreground/30",
};

const WATCHDOG_TONE_DOT: Readonly<Record<WatchdogTone, string>> = {
  healthy: "bg-success",
  muted: "bg-muted-foreground/30",
  attention: "bg-warning-foreground",
  danger: "bg-destructive",
};

function kindBadgeVariant(item: BotRouterInboxItem): "error" | "info" | "warning" | "secondary" {
  switch (item.kind) {
    case "watchdog_circuit_open":
      return "error";
    case "delivery_attention":
      return item.delivery?.reason === "delivery_exception" ||
        item.delivery?.reason === "sync_error"
        ? "error"
        : "info";
    case "approval":
    case "watchdog_confirmation":
    case "lane_attention":
      return "warning";
    case "user_input":
      return "info";
    default:
      return "secondary";
  }
}

function pullRequestChipLabel(pr: ThreadPullRequestLink, resolve: ReturnType<typeof useMessages>) {
  const snapshot = pr.snapshot;
  if (snapshot === null) return resolve(msg`PR #${{ number: pr.number }}`);
  if (snapshot.state === "merged") {
    return resolve(msg`PR #${{ number: pr.number }} · Merged`);
  }
  if (snapshot.state === "closed") {
    return resolve(msg`PR #${{ number: pr.number }} · Closed`);
  }
  return snapshot.isDraft
    ? resolve(msg`PR #${{ number: pr.number }} · Draft`)
    : resolve(msg`PR #${{ number: pr.number }} · Open`);
}

function deliveryChipLabel(item: WorkItemSummary, resolve: ReturnType<typeof useMessages>) {
  const issue = item.issue;
  if (issue === undefined) return null;
  const tracker =
    issue.provider === "meituan" ? "ONES" : issue.provider === "github" ? "GitHub" : null;
  if (tracker === null) return null;
  const summary = item.deliverySummary;
  return summary === undefined
    ? resolve(msg`${{ tracker }} #${{ issueId: issue.id }}`)
    : resolve(
        msg`${{ tracker }} #${{ issueId: issue.id }} · PR ${{ merged: summary.mergedPullRequests }}/${{ required: summary.requiredPullRequests }}`,
      );
}

function isRequirementTracker(value: string): value is "meituan" | "github" | "gitlab" | "linear" {
  return value === "meituan" || value === "github" || value === "gitlab" || value === "linear";
}

export function BotMissionPanel({
  environmentId,
  botName,
  overview,
  overviewLoading,
  overviewError,
  onRetryOverview,
  inbox,
  lanes,
  onOpenLane,
  onOpenLedger,
  activeTab: controlledTab,
  onTabChange,
  onHandoffStarted,
  showQueue = true,
  showFleet = true,
  bordered = true,
}: BotMissionPanelProps) {
  const gt = useGT();
  const [uncontrolledTab, setUncontrolledTab] = useState<BotMissionPanelTab>("queue");
  const showTabs = showQueue && showFleet;
  const activeTab: BotMissionPanelTab = showTabs
    ? (controlledTab ?? uncontrolledTab)
    : showFleet
      ? "fleet"
      : "queue";
  const isFleetTab = showFleet && activeTab === "fleet";
  const [nowMs, setNowMs] = useState(() => Date.now());
  const setActiveTab = (tab: BotMissionPanelTab) => {
    if (tab === "fleet") setNowMs(Date.now());
    onTabChange?.(tab);
    if (controlledTab === undefined) setUncontrolledTab(tab);
  };
  const serverConfigs = useServerConfigs();
  const serverConfig = serverConfigs.get(environmentId);
  const settings = serverConfig?.settings;
  const threads = useQuietThreadShells();
  const projects = useProjects();
  const watchdogQuery = useEnvironmentQuery(
    isFleetTab ? serverEnvironment.botWatchdogSnapshot({ environmentId, input: {} }) : null,
  );
  const workItemsSupported = serverConfig?.workItems === true;
  const workItemsQuery = useEnvironmentQuery(
    isFleetTab && workItemsSupported
      ? serverEnvironment.workItemsLive({ environmentId, input: { limit: 100 } })
      : null,
  );
  const fleet =
    !isFleetTab || settings === undefined
      ? EMPTY_FLEET
      : buildBotMissionFleet({
          environmentId,
          settings,
          threads,
          projects,
          lanes,
          watchdogTargets: watchdogQuery.data?.targets ?? [],
          workItems: workItemsQuery.data?.items ?? EMPTY_WORK_ITEMS,
          nowMs,
        });
  const activeFleetCount = isFleetTab
    ? fleet.activeRows.length
    : settings === undefined
      ? 0
      : threads.filter(
          (thread) =>
            thread.environmentId === environmentId &&
            isBotSupervisionEligible(thread, settings) &&
            isThreadSupervisedByBot(thread.id, settings),
        ).length;
  const todoProjects = filterNonBotProjects(projects, threads, serverConfigs).filter(
    (project) =>
      project.environmentId === environmentId && !project.isScratch && project.archivedAt === null,
  );
  const todoProject: MissionTodoProject | null =
    todoProjects[0] === undefined ? null : { id: todoProjects[0].id, title: todoProjects[0].title };
  const needsYou = inbox.buckets.needsYou;

  if (!showQueue && !showFleet) return null;

  return (
    <section
      aria-label={gt`Mission panel`}
      data-bot-mission-panel={activeTab}
      tabIndex={-1}
      className="flex min-w-0 flex-col outline-none"
    >
      {showTabs ? (
        <div className={cn(bordered && "border-t border-border/65", "px-2 pt-2 pb-1.5")}>
          <div
            role="tablist"
            aria-label={gt`Mission tabs`}
            className="grid grid-cols-2 items-center gap-0.5 rounded-lg bg-black/[0.04] p-0.5 dark:bg-white/[0.06]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "queue"}
              onClick={() => setActiveTab("queue")}
              className={cn(
                "inline-flex h-7 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-md px-1.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                activeTab === "queue"
                  ? "bg-background text-foreground shadow-2xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span className="truncate">{gt`Needs your call`}</span>
              {needsYou.length > 0 ? (
                <span className="shrink-0 text-2xs font-semibold tabular-nums text-warning-foreground">
                  {needsYou.length}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "fleet"}
              onClick={() => setActiveTab("fleet")}
              className={cn(
                "inline-flex h-7 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-md px-1.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                activeTab === "fleet"
                  ? "bg-background text-foreground shadow-2xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span className="truncate">{gt`Active & deliveries`}</span>
              {activeFleetCount > 0 ? (
                <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                  {activeFleetCount}
                </span>
              ) : null}
            </button>
          </div>
        </div>
      ) : null}

      {activeTab === "queue" ? (
        <MissionQueueTab
          environmentId={environmentId}
          botName={botName}
          inbox={inbox}
          overview={overview}
          overviewLoading={overviewLoading}
          overviewError={overviewError}
          onRetryOverview={onRetryOverview}
          activeCount={activeFleetCount}
          onOpenLane={onOpenLane}
        />
      ) : (
        <MissionFleetTab
          environmentId={environmentId}
          botName={botName}
          fleet={fleet}
          watchdog={watchdogQuery.data}
          watchdogPending={watchdogQuery.isPending}
          watchdogError={watchdogQuery.error}
          refreshWatchdog={() => {
            setNowMs(Date.now());
            watchdogQuery.refresh();
          }}
          workItemsSupported={workItemsSupported}
          refreshWorkItems={() => {
            setNowMs(Date.now());
            workItemsQuery.refresh();
          }}
          onOpenLane={onOpenLane}
          onOpenLedger={onOpenLedger}
          onRefreshOverview={onRetryOverview}
          onOpenThread={(threadId) => inbox.openThread(threadId)}
          todoProject={todoProject}
          projects={projects}
          onHandoffStarted={onHandoffStarted}
        />
      )}
    </section>
  );
}

function MissionQueueTab({
  environmentId,
  botName,
  inbox,
  overview,
  overviewLoading,
  overviewError,
  onRetryOverview,
  activeCount,
  onOpenLane,
}: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly inbox: BotInboxActions;
  readonly overview: BotRouterOverviewSnapshot | null;
  readonly overviewLoading: boolean;
  readonly overviewError: string | null;
  readonly onRetryOverview: () => void;
  readonly activeCount: number;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  const gt = useGT();
  const { needsYou, updates } = inbox.buckets;
  const loading = overviewLoading && overview === null;
  const failure = overview === null ? overviewError : null;
  const firstTimeEmpty = needsYou.length === 0 && activeCount === 0 && updates.length === 0;

  if (loading) {
    return (
      <div className="flex items-center gap-2 px-4 py-3 text-xs text-muted-foreground">
        <Spinner size="xs" />
        <span>{gt`Loading what needs your call…`}</span>
      </div>
    );
  }

  if (failure !== null) {
    return (
      <div className="px-2 pt-1 pb-2.5">
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-destructive/8 px-2.5 py-2 text-xs"
        >
          <span className="min-w-0 break-words text-destructive-foreground">
            {failure.trim() === "" ? gt`Could not load the inbox.` : failure}
          </span>
          <Button size="xs" variant="outline" onClick={onRetryOverview}>
            {gt`Retry`}
          </Button>
        </div>
      </div>
    );
  }

  if (firstTimeEmpty) {
    return (
      <div className="flex flex-col items-center px-4 py-6 text-center">
        <InboxIcon aria-hidden strokeWidth={1.5} className="mb-2 size-5 text-muted-foreground/70" />
        <p className="text-sm font-medium text-foreground">{gt`Nothing waiting for your call`}</p>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {gt`@mention ${{ name: botName }} in any thread or add a to-do to put it under supervision.`}
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col px-2 pt-0.5 pb-2">
      {needsYou.length === 0 ? (
        <div className="flex flex-col items-center px-2 py-5 text-center">
          <CircleCheckIcon aria-hidden strokeWidth={1.5} className="mb-2 size-5 text-success" />
          <p className="text-sm font-medium text-foreground">{gt`All caught up`}</p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {gt`No approvals, questions, or blockers need your decision right now.`}
          </p>
          {updates.length > 0 ? <RecentUpdates inbox={inbox} updates={updates} /> : null}
        </div>
      ) : (
        needsYou.map((item) => (
          <MissionDecisionCard
            key={item.id}
            item={item}
            inbox={inbox}
            environmentId={environmentId}
            onOpenLane={onOpenLane}
          />
        ))
      )}
    </div>
  );
}

function RecentUpdates({
  inbox,
  updates,
}: {
  readonly inbox: BotInboxActions;
  readonly updates: ReadonlyArray<BotRouterUpdateGroup>;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <section className="mt-4 flex w-full flex-col gap-0.5 border-t border-border/65 pt-2.5 text-left">
      <h3 className="px-2.5 pb-0.5 text-2xs font-medium text-muted-foreground">
        {gt`Recent updates`}
      </h3>
      {updates.map((group) => {
        const busy = inbox.busyGroupKeys.has(group.key) || inbox.clearingAllUpdates;
        const timeLabel = formatRelativeTimeLabel(group.latestCreatedAt, undefined, m);
        const firstItem = group.items[0];
        const summary = firstItem === undefined ? "" : formatBotInboxSummary(firstItem, m);
        return (
          <div
            key={group.key}
            data-bot-update-group-key={group.key}
            className="flex min-w-0 items-start gap-1.5 rounded-lg px-2.5 py-1.5 transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.08]"
          >
            <button
              type="button"
              disabled={group.targetThreadId === null}
              onClick={() => {
                if (group.targetThreadId !== null) inbox.openThread(group.targetThreadId);
              }}
              className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default"
            >
              <div className="flex min-w-0 items-baseline justify-between gap-2">
                <span
                  data-privacy="title"
                  className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
                >
                  {group.targetTitle}
                </span>
                {timeLabel !== "" ? (
                  <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                    {timeLabel}
                  </span>
                ) : null}
              </div>
              {summary.trim() !== "" ? (
                <span
                  data-privacy="message"
                  className="min-w-0 truncate text-2xs text-muted-foreground"
                >
                  {summary}
                </span>
              ) : null}
            </button>
            {inbox.permissions.canDismiss ? (
              <ThreadDetailsControl
                part="icon"
                disabled={busy}
                aria-label={gt`Dismiss update`}
                onClick={() => void inbox.dismissGroup(group)}
              >
                {busy ? <Spinner size="xs" /> : <XIcon className="size-3" aria-hidden />}
              </ThreadDetailsControl>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

function MissionDecisionCard({
  item,
  inbox,
  environmentId,
  onOpenLane,
}: {
  readonly item: BotRouterInboxItem;
  readonly inbox: BotInboxActions;
  readonly environmentId: EnvironmentId;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [triageExpanded, setTriageExpanded] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | undefined>(undefined);

  const triage = item.kind === "triage_proposal" ? item.triage : undefined;
  const delivery = item.delivery;
  const issueCreate = item.kind === "issue_create_confirm" ? item.issueCreate : undefined;
  const candidateProjects = triage?.candidateProjects ?? [];
  const hasProjectChoices = candidateProjects.length > 1;
  const selectedCandidate = candidateProjects.find(
    (candidate) => candidate.projectId === selectedProjectId,
  );
  const activeProjectId = selectedCandidate?.projectId ?? triage?.projectId;
  const activeProjectTitle = selectedCandidate?.projectTitle ?? triage?.projectTitle;
  const projectOverride =
    hasProjectChoices && activeProjectId !== undefined ? { projectId: activeProjectId } : undefined;
  const primaryOptions =
    activeProjectId === undefined
      ? projectOverride
      : projectOverride !== undefined
        ? { ...projectOverride, selectedProjectId: activeProjectId }
        : { selectedProjectId: activeProjectId };
  const primary = inbox.resolvePrimaryAction(item, primaryOptions);
  const activeAction = inbox.busyByItemId[item.id];
  const anyBusy = activeAction !== undefined;
  const targetThreadId = item.targetThreadId;
  const requestThreadId = item.requestThreadId ?? item.targetThreadId;
  const primaryOpenThreadId =
    item.kind === "approval" || item.kind === "user_input"
      ? (item.requestThreadId ?? item.targetThreadId)
      : item.targetThreadId;
  const openThreadId = primaryOpenThreadId ?? requestThreadId;
  const laneThreadId = item.laneThreadId;
  const laneExists = laneThreadId !== null && inbox.existingLaneIds.has(String(laneThreadId));
  const summaryBody = formatBotInboxSummary(item, m);
  const timeLabel = formatRelativeTimeLabel(item.createdAt, undefined, m);
  const deliveryPullRequests = delivery?.pullRequests ?? [];
  const deliveryServices = delivery?.services ?? [];
  const hiddenPullRequests =
    delivery === undefined
      ? 0
      : Math.max(0, delivery.requiredPullRequests - deliveryPullRequests.length);
  const hiddenServices =
    delivery === undefined ? 0 : Math.max(0, delivery.changedServices - deliveryServices.length);

  const openItemThread = (threadId: ThreadId) => {
    if (botLaneTargetThreadId(threadId) !== null) {
      onOpenLane(threadId);
      return;
    }
    inbox.openThread(threadId);
  };

  const openTarget = () => {
    if (primaryOpenThreadId !== null) {
      openItemThread(primaryOpenThreadId);
      return;
    }
    if (delivery !== undefined) {
      inbox.viewRequirement(item);
      return;
    }
    if (triage !== undefined) {
      void navigate({
        to: "/bot",
        search: {
          env: environmentId,
          view: "ledger",
          ledgerTab: "issues",
          environmentId,
          issueId: triage.issueKey,
          issueUrl: triage.issueUrl,
          issueProjectId: triage.projectId,
          issueScope: triage.scope,
          ...(isRequirementTracker(triage.tracker)
            ? {
                issueProvider: triage.tracker,
                issueTracker: triage.tracker,
              }
            : {}),
        },
      });
    }
  };

  const approval = item.kind === "approval" ? item.approval : undefined;
  const approvalLive =
    approval !== undefined &&
    approval.responseCapability === "live" &&
    inbox.permissions.canRespondToRuntimeRequest &&
    requestThreadId !== null;
  const approvalUnavailable = approval !== undefined && approval.responseCapability !== "live";
  const approvalSessionOption = approval?.options?.find(
    (option) => option.decision === "acceptForSession",
  );
  const canAcceptForSession =
    approvalLive && (approval?.options === undefined || approvalSessionOption !== undefined);
  const approvalPrompt = approval?.prompt?.trim() ?? "";

  const firstQuestion = item.kind === "user_input" ? item.userInput?.questions[0] : undefined;
  const userInputQuestions = item.kind === "user_input" ? (item.userInput?.questions ?? []) : [];
  const quickQuestion =
    firstQuestion !== undefined &&
    item.userInput !== undefined &&
    item.userInput.questions.length === 1 &&
    firstQuestion.multiSelect !== true &&
    item.userInput.responseCapability !== "not_resumable" &&
    inbox.permissions.canRespondToRuntimeRequest &&
    requestThreadId !== null &&
    firstQuestion.options.length >= 1 &&
    firstQuestion.options.length <= 4
      ? firstQuestion
      : null;
  const userInputHint =
    item.kind === "user_input" && quickQuestion === null
      ? firstQuestion?.multiSelect === true
        ? gt`This question asks for multiple selections. Open the thread to answer.`
        : userInputQuestions.length > 1
          ? gt`${{ count: userInputQuestions.length }} questions in this request. Open the thread to answer.`
          : item.userInput?.responseCapability === "not_resumable"
            ? gt`This question can no longer be answered here. Open the thread to continue.`
            : gt`Reply in the original thread to continue.`
      : null;

  const showSkipRelease =
    delivery !== undefined &&
    delivery.canSkipRelease === true &&
    inbox.permissions.canSkipRelease &&
    inbox.permissions.canRefreshDelivery;
  const canDismissItem = inbox.permissions.canDismiss && canDismissBotRouterInboxItem(item);
  const showOpenSupervision = laneExists && laneThreadId !== null;
  const canMute = inbox.permissions.canAct && targetThreadId !== null;
  const showApprovalActions = item.kind === "approval" && approvalLive;
  const showPrimaryOpenThread =
    item.kind === "user_input" && quickQuestion === null && openThreadId !== null;

  const isWatchdogItem =
    item.kind === "watchdog_circuit_open" || item.kind === "watchdog_confirmation";
  const watchdogFingerprint = isWatchdogItem ? (item.watchdog?.fingerprint?.trim() ?? "") : "";
  const watchdogDetail = isWatchdogItem ? (item.detail?.trim() ?? "") : "";
  const showWatchdogFingerprint =
    watchdogFingerprint !== "" && !summaryBody.includes(watchdogFingerprint);
  const showWatchdogDetail =
    watchdogDetail !== "" &&
    watchdogDetail !== watchdogFingerprint &&
    !summaryBody.includes(watchdogDetail);

  const issueTrackerLabel =
    issueCreate === undefined ? null : formatIssueTrackerLabel(issueCreate.tracker);
  const issueTargetLabel =
    issueCreate === undefined
      ? null
      : [issueCreate.projectTitle, issueCreate.scope]
          .filter((part): part is string => part !== undefined && part.trim() !== "")
          .join(" · ");

  const trailingOpenThreadId = showPrimaryOpenThread
    ? null
    : item.kind === "lane_attention" && !showOpenSupervision
      ? null
      : openThreadId;

  const dismissButton = canDismissItem ? (
    <Button size="xs" variant="outline" disabled={anyBusy} onClick={() => void inbox.dismiss(item)}>
      {activeAction === "dismiss" ? <Spinner size="xs" /> : null}
      {gt`Dismiss`}
    </Button>
  ) : null;

  return (
    <article
      data-bot-inbox-card-id={item.id}
      className="flex min-w-0 flex-col gap-1.5 border-b border-border/60 px-2.5 py-2.5 first:pt-2 last:border-b-0"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex shrink-0">
          <Badge variant={kindBadgeVariant(item)} size="sm">
            {m(BOT_ROUTER_INBOX_KIND_LABELS[item.kind])}
          </Badge>
        </span>
        {timeLabel !== "" ? (
          <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">{timeLabel}</span>
        ) : null}
      </div>

      <button
        type="button"
        data-privacy="title"
        onClick={openTarget}
        className="min-w-0 cursor-pointer line-clamp-2 text-left text-xs font-semibold leading-snug text-foreground outline-none transition-colors hover:text-foreground/75 focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {item.targetTitle}
      </button>

      {summaryBody.trim() !== "" ? (
        <p
          data-privacy="message"
          className="line-clamp-2 text-xs leading-relaxed text-muted-foreground"
        >
          {summaryBody}
        </p>
      ) : null}

      {item.kind === "delivery_attention" && delivery !== undefined ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {deliveryPullRequests.map((pr) => {
            const prState = pr.merged ? gt`Merged` : gt`Awaiting merge`;
            return (
              <Badge
                key={pr.url}
                variant={pr.merged ? "success" : "secondary"}
                size="sm"
                data-privacy="title"
              >
                {gt`${{ ref: formatDeliveryPullRequestShortRef(pr.url) }} · ${{ state: prState }}`}
              </Badge>
            );
          })}
          {hiddenPullRequests > 0 ? (
            <Badge variant="secondary" size="sm">
              {gt`+${{ count: hiddenPullRequests }}`}
            </Badge>
          ) : null}
          {delivery.provider === "meituan" && delivery.changedServices === 0 ? (
            <Badge variant="secondary" size="sm">{gt`No MCM services (PR-only)`}</Badge>
          ) : deliveryServices.length > 0 ? (
            <>
              {deliveryServices.map((service) => (
                <Badge
                  key={`${service.appkey}/${service.target}`}
                  variant={service.released ? "success" : "secondary"}
                  size="sm"
                >
                  <span className="font-mono">{service.appkey}</span> · {service.target}
                </Badge>
              ))}
              {hiddenServices > 0 ? (
                <Badge variant="secondary" size="sm">
                  {gt`+${{ count: hiddenServices }}`}
                </Badge>
              ) : null}
            </>
          ) : delivery.provider === "meituan" && delivery.changedServices > 0 ? (
            <Badge variant="secondary" size="sm">
              {gt`${plural(
                { count: delivery.changedServices },
                {
                  one: part`${{ count: delivery.changedServices }} changed service`,
                  other: part`${{ count: delivery.changedServices }} changed services`,
                },
              )}`}
            </Badge>
          ) : null}
        </div>
      ) : null}

      {item.kind === "approval" && approvalPrompt !== "" ? (
        <div
          data-privacy="message"
          className="truncate rounded-lg bg-black/[0.035] px-2.5 py-1.5 font-mono text-xs text-foreground/90 dark:bg-white/[0.06]"
        >
          {approvalPrompt}
        </div>
      ) : null}

      {approvalUnavailable ? (
        <p className="text-2xs leading-relaxed text-muted-foreground">
          {gt`This request can no longer be approved here. Open the thread to continue.`}
        </p>
      ) : null}

      {userInputHint !== null ? (
        <p className="text-2xs leading-relaxed text-muted-foreground">{userInputHint}</p>
      ) : null}

      {showWatchdogFingerprint || showWatchdogDetail ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
          {showWatchdogFingerprint ? (
            <span className="min-w-0 font-mono break-all">{watchdogFingerprint}</span>
          ) : null}
          {showWatchdogDetail ? (
            <span data-privacy="message" className="min-w-0 break-words">
              {watchdogDetail}
            </span>
          ) : null}
        </div>
      ) : null}

      {issueCreate !== undefined ? (
        <div className="flex min-w-0 flex-col gap-1.5 rounded-lg bg-black/[0.035] px-2.5 py-2 text-2xs dark:bg-white/[0.06]">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {issueTrackerLabel !== null ? (
              <Badge variant="secondary" size="sm">
                {issueTrackerLabel}
              </Badge>
            ) : null}
            {issueTargetLabel !== null && issueTargetLabel !== "" ? (
              <span data-privacy="project" className="min-w-0 truncate text-muted-foreground">
                {issueTargetLabel}
              </span>
            ) : null}
          </div>
          {issueCreate.body !== undefined && issueCreate.body.trim() !== "" ? (
            <p
              data-privacy="message"
              className="line-clamp-2 leading-relaxed break-words whitespace-pre-wrap text-muted-foreground"
            >
              {issueCreate.body.trim()}
            </p>
          ) : null}
          {(issueCreate.labels ?? []).length > 0 ? (
            <div className="flex flex-wrap items-center gap-1">
              {(issueCreate.labels ?? []).map((label) => (
                <Badge key={label} variant="secondary" size="sm">
                  {label}
                </Badge>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {triage !== undefined && triageExpanded ? (
        <div className="grid grid-cols-[2.75rem_minmax(0,1fr)] gap-x-2 gap-y-1 rounded-lg bg-black/[0.035] px-2.5 py-1.5 text-2xs leading-relaxed dark:bg-white/[0.06]">
          <span className="font-medium text-muted-foreground">{gt`Files`}</span>
          <span
            data-privacy={triage.suspectedFiles.length > 0 ? "message" : undefined}
            className="min-w-0 break-words font-mono text-foreground/90"
          >
            {triage.suspectedFiles.length === 0
              ? gt`No files inferred yet`
              : triage.suspectedFiles.join(", ")}
          </span>
          {triage.missingInfo.trim() === "" ? null : (
            <>
              <span className="font-medium text-muted-foreground">{gt`Missing`}</span>
              <span data-privacy="message" className="min-w-0 break-words text-foreground/90">
                {triage.missingInfo}
              </span>
            </>
          )}
          {activeProjectTitle === undefined ? null : (
            <>
              <span className="font-medium text-muted-foreground">{gt`Project`}</span>
              {hasProjectChoices && inbox.permissions.canActOnTriage ? (
                <div className="min-w-0">
                  <Menu>
                    <MenuTrigger
                      render={<Button size="xs" variant="ghost-muted" disabled={anyBusy} />}
                    >
                      <span data-privacy="project" className="max-w-36 truncate">
                        {activeProjectTitle}
                      </span>
                      <ChevronDownIcon aria-hidden className="size-3 shrink-0" />
                    </MenuTrigger>
                    <MenuPopup align="start">
                      {candidateProjects.map((candidate) => {
                        const selected = candidate.projectId === activeProjectId;
                        return (
                          <MenuItem
                            key={candidate.projectId}
                            disabled={anyBusy}
                            onClick={() => setSelectedProjectId(candidate.projectId)}
                          >
                            {selected ? (
                              <CheckIcon aria-hidden />
                            ) : (
                              <span aria-hidden className="size-3.5 shrink-0" />
                            )}
                            <MenuItemLabel data-privacy="project">
                              {candidate.projectTitle}
                            </MenuItemLabel>
                          </MenuItem>
                        );
                      })}
                    </MenuPopup>
                  </Menu>
                </div>
              ) : (
                <span data-privacy="project" className="min-w-0 break-words text-foreground/90">
                  {activeProjectTitle}
                </span>
              )}
            </>
          )}
          {triage.matchedThread !== undefined ? (
            <>
              <span className="font-medium text-muted-foreground">{gt`Thread`}</span>
              <span data-privacy="title" className="min-w-0 break-words text-foreground/90">
                {triage.matchedThread.title}
              </span>
              {triage.matchedThread.branch !== null && triage.matchedThread.branch.trim() !== "" ? (
                <>
                  <span className="font-medium text-muted-foreground">{gt`Branch`}</span>
                  <span className="min-w-0 break-words font-mono text-foreground/90">
                    {triage.matchedThread.branch}
                  </span>
                </>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        {showApprovalActions ? (
          <>
            <Button
              size="xs"
              variant="default"
              disabled={anyBusy}
              onClick={() => void inbox.approve(item)}
            >
              {activeAction === "approve" ? <Spinner size="xs" /> : null}
              {gt({ context: "verb, allows a pending permission request" })`Allow`}
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={anyBusy}
              onClick={() => void inbox.decline(item)}
            >
              {activeAction === "decline" ? <Spinner size="xs" /> : null}
              {gt`Decline`}
            </Button>
            {canAcceptForSession ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={anyBusy}
                      aria-label={gt`More approval actions`}
                    />
                  }
                >
                  <EllipsisIcon className="size-3.5" aria-hidden />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuItem
                    disabled={anyBusy}
                    onClick={() => void inbox.approve(item, "acceptForSession")}
                  >
                    {gt`Allow for session`}
                  </MenuItem>
                </MenuPopup>
              </Menu>
            ) : null}
          </>
        ) : null}

        {quickQuestion !== null ? (
          <>
            {activeAction === "answer_user_input" ? <Spinner size="xs" /> : null}
            {quickQuestion.options.map((option, index) => (
              <Button
                key={`${option.value ?? option.label}:${option.description}`}
                size="xs"
                variant={index === 0 ? "default" : "outline"}
                disabled={anyBusy}
                onClick={() =>
                  void inbox.answerUserInput(item, {
                    [quickQuestion.id]: option.value ?? option.label,
                  })
                }
              >
                {option.label}
              </Button>
            ))}
          </>
        ) : null}

        {item.kind === "watchdog_circuit_open" || item.kind === "watchdog_confirmation" ? (
          <>
            {primary !== null ? (
              <Button size="xs" variant="default" disabled={anyBusy} onClick={primary.run}>
                {primary.busy ? <Spinner size="xs" /> : null}
                {primary.label}
              </Button>
            ) : null}
            {canMute ? (
              <Button
                size="xs"
                variant="outline"
                disabled={anyBusy}
                onClick={() => void inbox.muteThread(item)}
              >
                {activeAction === "mute_1h" ? <Spinner size="xs" /> : null}
                {gt`Mute 1h`}
              </Button>
            ) : null}
          </>
        ) : null}

        {triage !== undefined ? (
          <>
            {primary !== null ? (
              <Button size="xs" variant="default" disabled={anyBusy} onClick={primary.run}>
                {primary.busy ? <Spinner size="xs" /> : null}
                {primary.label}
              </Button>
            ) : null}
            {inbox.permissions.canActOnTriage ? (
              <Button
                size="xs"
                variant="outline"
                disabled={anyBusy}
                onClick={() => void inbox.runTriageAction(item, "add_todo", projectOverride)}
              >
                {activeAction === "add_todo" ? <Spinner size="xs" /> : null}
                {gt`Save to To do`}
              </Button>
            ) : null}
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={anyBusy}
                    aria-label={gt`More actions`}
                  />
                }
              >
                <EllipsisIcon className="size-3.5" aria-hidden />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem onClick={() => setTriageExpanded((value) => !value)}>
                  {triageExpanded ? gt`Hide details` : gt`Details`}
                </MenuItem>
                {inbox.permissions.canActOnTriage ? (
                  <>
                    <MenuItem
                      disabled={anyBusy}
                      onClick={() => void inbox.runTriageAction(item, "clarify")}
                    >
                      {gt`Clarify`}
                    </MenuItem>
                    <MenuItem
                      disabled={anyBusy}
                      onClick={() => void inbox.runTriageAction(item, "ignore")}
                    >
                      {gt`Ignore`}
                    </MenuItem>
                  </>
                ) : null}
              </MenuPopup>
            </Menu>
          </>
        ) : null}

        {item.kind === "delivery_attention" && delivery !== undefined ? (
          <>
            {primary !== null ? (
              <Button size="xs" variant="default" disabled={anyBusy} onClick={primary.run}>
                {primary.busy ? <Spinner size="xs" /> : null}
                {primary.label}
              </Button>
            ) : null}
            {showSkipRelease ? (
              <Button
                size="xs"
                variant="outline"
                disabled={anyBusy}
                onClick={() => void inbox.skipRelease(item)}
              >
                {activeAction === "skip_release" ? <Spinner size="xs" /> : null}
                {gt`Skip release & finish`}
              </Button>
            ) : null}
            {!showSkipRelease || openThreadId === null ? (
              <Button size="xs" variant="outline" onClick={() => inbox.viewRequirement(item)}>
                {gt`View requirement`}
              </Button>
            ) : null}
          </>
        ) : null}

        {item.kind === "issue_create_confirm" ? (
          <>
            {primary !== null ? (
              <Button size="xs" variant="default" disabled={anyBusy} onClick={primary.run}>
                {primary.busy ? <Spinner size="xs" /> : null}
                {primary.label}
              </Button>
            ) : null}
            {dismissButton}
          </>
        ) : null}

        {item.kind === "lane_attention" ? (
          <>
            {showOpenSupervision && laneThreadId !== null ? (
              <Button size="xs" variant="default" onClick={() => onOpenLane(laneThreadId)}>
                {gt`Open supervision`}
              </Button>
            ) : openThreadId !== null ? (
              <Button size="xs" variant="default" onClick={() => openItemThread(openThreadId)}>
                {gt`Open thread`}
                <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
              </Button>
            ) : null}
            {dismissButton}
          </>
        ) : null}

        {showPrimaryOpenThread && openThreadId !== null ? (
          <Button size="xs" variant="default" onClick={() => openItemThread(openThreadId)}>
            {gt`Open thread`}
            <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
          </Button>
        ) : null}

        {trailingOpenThreadId !== null ? (
          <span className="ml-auto flex shrink-0">
            <Button size="xs" variant="ghost" onClick={() => openItemThread(trailingOpenThreadId)}>
              {gt`Open thread`}
              <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
            </Button>
          </span>
        ) : null}
      </div>
    </article>
  );
}

function MissionFleetTab({
  environmentId,
  botName,
  fleet,
  watchdog,
  watchdogPending,
  watchdogError,
  refreshWatchdog,
  workItemsSupported,
  refreshWorkItems,
  onOpenLane,
  onOpenLedger,
  onRefreshOverview,
  onOpenThread,
  todoProject,
  projects,
  onHandoffStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly fleet: BotMissionFleetModel;
  readonly watchdog: BotWatchdogSnapshot | null;
  readonly watchdogPending: boolean;
  readonly watchdogError: string | null;
  readonly refreshWatchdog: () => void;
  readonly workItemsSupported: boolean;
  readonly refreshWorkItems: () => void;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
  readonly onOpenLedger: () => void;
  readonly onRefreshOverview: () => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly todoProject: MissionTodoProject | null;
  readonly projects: ReadonlyArray<MissionProject>;
  readonly onHandoffStarted?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [expandedRowId, setExpandedRowId] = useState<ThreadId | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [healthOpen, setHealthOpen] = useState(false);
  const [pausedOpen, setPausedOpen] = useState(false);
  const canActWatchdog = useAtomValue(
    serverEnvironment.botWatchdogAction.permissionAtom(environmentId),
  );
  const canManageSupervision = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const runWatchdogAction = useAtomCommand(serverEnvironment.botWatchdogAction, {
    reportFailure: false,
  });

  const allWatchdogTargets = withBotTarget(watchdog?.botTarget, watchdog?.targets ?? []);
  const attentionCount = countWatchdogAttention(allWatchdogTargets);
  const openCircuits = countOpenCircuits(allWatchdogTargets);
  const hasDanger =
    openCircuits > 0 ||
    allWatchdogTargets.some((target) => watchdogTone(target.healthStatus) === "danger");
  const healthTone: WatchdogTone = hasDanger
    ? "danger"
    : attentionCount > 0
      ? "attention"
      : "healthy";
  const healthLabel =
    attentionCount > 0
      ? gt`${{ count: attentionCount }} attention`
      : gt`Healthy · ${{ seconds: watchdog?.tier1IntervalSeconds ?? 45 }}s`;
  const botTarget = watchdog?.botTarget ?? null;
  const botTargetTone = watchdogTone(botTarget?.healthStatus);
  const botTargetLabel =
    botTarget !== null
      ? m(WATCHDOG_HEALTH_LABELS[botTarget.healthStatus])
      : watchdogError !== null
        ? gt`Unavailable`
        : gt`Checking…`;
  const summaryLabel =
    fleet.summary.total === 0
      ? gt`No supervised tasks yet`
      : fleet.summary.danger > 0
        ? gt`${{ running: fleet.summary.running }} running · ${{ attention: fleet.summary.attention }} waiting · ${{ danger: fleet.summary.danger }} paused`
        : gt`${{ running: fleet.summary.running }} running · ${{ attention: fleet.summary.attention }} waiting`;

  const runRowWatchdogAction = async (
    row: BotMissionFleetRow,
    action: "reset_circuit" | "mute" | "unmute",
  ) => {
    if (!canActWatchdog || busyKey !== null) return;
    setBusyKey(`${row.threadId}:${action}`);
    const result = await runWatchdogAction({
      environmentId,
      input: {
        threadId: row.threadId,
        action,
        ...(action === "mute" ? { durationMinutes: 60 } : {}),
      },
    });
    setBusyKey(null);
    if (result._tag === "Success") {
      refreshWatchdog();
      onRefreshOverview();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update supervision`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const setSupervision = async (threadId: ThreadId, action: "pause" | "resume", key: string) => {
    if (!canManageSupervision || busyKey !== null) return;
    setBusyKey(key);
    const result = await updateBotSupervision(environmentId, threadId, action);
    setBusyKey(null);
    if (result === null) return;
    if (result._tag === "Success") {
      onRefreshOverview();
      refreshWatchdog();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update ${{ name: botName }} supervision`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const openWorkItem = (item: WorkItemSummary) => {
    void navigate({
      to: "/bot",
      search: {
        env: environmentId,
        view: "ledger",
        workItemId: item.id,
        environmentId,
        ...(item.issue
          ? {
              provider: item.issue.provider,
              issueProvider: item.issue.provider,
              issueId: item.issue.id,
              issueUrl: item.issue.url,
              issueProjectId: item.projectId,
              issueScope: item.issue.repository,
            }
          : {}),
      },
    });
  };

  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex min-w-0 flex-col px-2 pt-0.5 pb-1.5">
        <div className="flex shrink-0 flex-col gap-1.5 pb-1">
          <div className="flex min-h-8 min-w-0 items-center justify-between gap-1.5 px-2.5">
            <span className="min-w-0 truncate text-2xs tabular-nums text-muted-foreground">
              {summaryLabel}
            </span>
            <ThreadDetailsControl
              part="meta"
              aria-expanded={healthOpen}
              onClick={() => setHealthOpen((value) => !value)}
              className="shrink-0"
            >
              <span
                aria-hidden
                className={cn("size-1.5 shrink-0 rounded-full", WATCHDOG_TONE_DOT[healthTone])}
              />
              <span className="tabular-nums">{healthLabel}</span>
            </ThreadDetailsControl>
          </div>
          {healthOpen ? (
            <div className="mx-0.5 flex flex-col gap-2 rounded-lg bg-black/[0.035] px-2.5 py-2 text-xs dark:bg-white/[0.06]">
              {watchdogError !== null ? (
                <p role="alert" className="text-destructive-foreground">
                  {watchdogError}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  {gt`${{ name: botName }} self-check`}
                </span>
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      WATCHDOG_TONE_DOT[botTargetTone],
                    )}
                  />
                  {botTargetLabel}
                </span>
              </div>
              {botTarget !== null ? (
                <span className="text-2xs tabular-nums text-muted-foreground">
                  {gt`Recovery ${{ count: formatRecoveryCount(botTarget.recoveryCount, botTarget.maxRecoveryAttempts) }}`}
                </span>
              ) : null}
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={watchdogPending}
                  onClick={refreshWatchdog}
                >
                  {watchdogPending ? <Spinner size="xs" /> : null}
                  {gt`Refresh`}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  render={
                    <a
                      href={`/bot?env=${encodeURIComponent(String(environmentId))}&view=watchdog`}
                      onClick={(event) => {
                        event.preventDefault();
                        void navigate({
                          to: "/bot",
                          search: { env: environmentId, view: "watchdog" },
                        });
                      }}
                    />
                  }
                >
                  {gt`Full diagnostics`}
                </Button>
              </div>
            </div>
          ) : null}
        </div>

        <div className="flex flex-col gap-2 pb-0.5">
          {fleet.activeRows.length === 0 ? (
            <p className="px-2.5 py-3 text-center text-xs text-muted-foreground">
              {gt`No active supervision sessions.`}
            </p>
          ) : (
            <ul className="flex flex-col divide-y divide-border/50">
              {fleet.activeRows.map((row) => {
                const expanded = expandedRowId === row.threadId;
                const canDiagnose = row.circuitOpen || row.faultSummary !== null;
                const canSupervise = row.laneExists || row.lastEventSummary !== null || row.muted;
                const expandable = canDiagnose || canSupervise;
                const triggerLabel = canDiagnose ? gt`Diagnosis` : gt`Supervision`;
                const firstPr = row.pullRequests[0] ?? null;
                const prLabel = firstPr === null ? null : pullRequestChipLabel(firstPr, m);
                const deliveryLabel =
                  row.delivery === null ? null : deliveryChipLabel(row.delivery, m);
                const lane = row.lane;
                return (
                  <li
                    key={row.threadId}
                    data-bot-fleet-row-id={row.threadId}
                    className="flex min-w-0 flex-col gap-1 py-2 first:pt-1 last:pb-0.5"
                  >
                    <div className="flex min-w-0 items-center gap-1.5 px-2.5">
                      <span
                        aria-hidden
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          FLEET_STATUS_DOT[row.status],
                        )}
                      />
                      <button
                        type="button"
                        data-privacy="title"
                        onClick={() => onOpenThread(row.threadId)}
                        className="min-w-0 flex-1 cursor-pointer truncate text-left text-xs font-medium text-foreground outline-none transition-colors hover:text-foreground/75 focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        {row.title}
                      </button>
                      {expandable ? (
                        <ThreadDetailsControl
                          part="meta"
                          aria-expanded={expanded}
                          onClick={() => setExpandedRowId(expanded ? null : row.threadId)}
                        >
                          {triggerLabel}
                          <ChevronDownIcon
                            aria-hidden
                            strokeWidth={1.5}
                            className={cn(
                              "size-3 shrink-0 transition-transform",
                              !expanded && "-rotate-90",
                            )}
                          />
                        </ThreadDetailsControl>
                      ) : (
                        <ThreadDetailsControl
                          part="icon"
                          aria-label={gt`Open thread`}
                          onClick={() => onOpenThread(row.threadId)}
                        >
                          <ArrowUpRightIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                        </ThreadDetailsControl>
                      )}
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 ps-5.5 pe-2.5 text-2xs text-muted-foreground">
                      {row.projectTitle !== null ? (
                        <span
                          data-privacy="project"
                          className="max-w-32 min-w-0 truncate font-mono"
                        >
                          {row.projectIsScratch === true ? gt`No project` : row.projectTitle}
                        </span>
                      ) : null}
                      {prLabel !== null && firstPr !== null ? (
                        <Badge variant="secondary" size="sm" data-privacy="title">
                          {prLabel}
                        </Badge>
                      ) : null}
                      {deliveryLabel !== null && row.delivery !== null ? (
                        <Badge variant="secondary" size="sm" data-privacy="title">
                          {deliveryLabel}
                        </Badge>
                      ) : null}
                      {row.circuitOpen ? (
                        <Badge variant="destructive" size="sm">
                          {gt`Auto-retry paused`}
                        </Badge>
                      ) : null}
                      {row.muted ? (
                        <Badge variant="secondary" size="sm">
                          {gt`Muted`}
                        </Badge>
                      ) : null}
                    </div>

                    {expanded ? (
                      <div className="mx-0.5 mt-1 flex flex-col gap-2 rounded-lg bg-black/[0.035] p-2.5 dark:bg-white/[0.06]">
                        {row.faultSummary !== null ? (
                          <div className="flex flex-col gap-0.5">
                            <span className="text-2xs font-medium text-destructive-foreground">
                              {gt`Fault diagnosis`}
                            </span>
                            <p
                              data-privacy="message"
                              className="text-xs leading-relaxed break-words text-destructive-foreground"
                            >
                              {row.faultSummary}
                            </p>
                          </div>
                        ) : null}
                        {row.laneExists ? (
                          <FleetLaneGoal environmentId={environmentId} threadId={row.threadId} />
                        ) : null}
                        {row.lastEventSummary !== null ? (
                          <div className="flex flex-col gap-0.5">
                            <span className="text-2xs font-medium text-muted-foreground">
                              {gt`Latest supervision note`}
                            </span>
                            <p
                              data-privacy="message"
                              className="text-xs leading-relaxed break-words text-foreground/90"
                            >
                              {row.lastEventSummary}
                            </p>
                          </div>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-1.5">
                          {row.circuitOpen ? (
                            <>
                              <Button
                                size="xs"
                                variant="default"
                                disabled={busyKey !== null || !canActWatchdog}
                                onClick={() => void runRowWatchdogAction(row, "reset_circuit")}
                              >
                                {busyKey === `${row.threadId}:reset_circuit` ? (
                                  <Spinner size="xs" />
                                ) : null}
                                {gt`Resume & retry`}
                              </Button>
                              {row.muted ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={busyKey !== null || !canActWatchdog}
                                  onClick={() => void runRowWatchdogAction(row, "unmute")}
                                >
                                  {busyKey === `${row.threadId}:unmute` ? (
                                    <Spinner size="xs" />
                                  ) : null}
                                  {gt`Unmute`}
                                </Button>
                              ) : (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={busyKey !== null || !canActWatchdog}
                                  onClick={() => void runRowWatchdogAction(row, "mute")}
                                >
                                  {busyKey === `${row.threadId}:mute` ? (
                                    <Spinner size="xs" />
                                  ) : null}
                                  {gt`Mute 1h`}
                                </Button>
                              )}
                            </>
                          ) : (
                            <>
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={busyKey !== null || !canManageSupervision}
                                onClick={() =>
                                  void setSupervision(
                                    row.threadId,
                                    "pause",
                                    `${row.threadId}:pause`,
                                  )
                                }
                              >
                                {busyKey === `${row.threadId}:pause` ? <Spinner size="xs" /> : null}
                                {gt`Pause supervision`}
                              </Button>
                              {row.muted ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={busyKey !== null || !canActWatchdog}
                                  onClick={() => void runRowWatchdogAction(row, "unmute")}
                                >
                                  {busyKey === `${row.threadId}:unmute` ? (
                                    <Spinner size="xs" />
                                  ) : null}
                                  {gt`Unmute`}
                                </Button>
                              ) : null}
                              {row.laneExists && lane !== null ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  onClick={() => onOpenLane(lane.laneThreadId)}
                                >
                                  {gt`Open supervision`}
                                </Button>
                              ) : null}
                            </>
                          )}
                          <span className="ml-auto flex shrink-0">
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => onOpenThread(row.threadId)}
                            >
                              {gt`Open thread`}
                              <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                            </Button>
                          </span>
                        </div>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          {fleet.unlinkedDeliveries.length > 0 ? (
            <section className="flex flex-col gap-0.5 border-t border-border/65 pt-2">
              <h3 className="px-2.5 pb-0.5 text-2xs font-medium text-muted-foreground">
                {gt`Other deliveries`}
              </h3>
              <div className="flex flex-col gap-0.5">
                {fleet.unlinkedDeliveries.map((item) => {
                  const deliveryLabel = deliveryChipLabel(item, m);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => openWorkItem(item)}
                      className="flex min-w-0 cursor-pointer flex-col items-start gap-1 rounded-lg px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.08]"
                    >
                      <span
                        data-privacy="title"
                        className="w-full min-w-0 truncate text-xs font-medium text-foreground"
                      >
                        {item.title}
                      </span>
                      {deliveryLabel !== null ? (
                        <Badge variant="secondary" size="sm" data-privacy="title">
                          {deliveryLabel}
                        </Badge>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {fleet.pausedRows.length > 0 ? (
            <section className="flex flex-col gap-0.5 border-t border-border/65 pt-2">
              <ThreadDetailsControl
                part="row"
                tone="muted"
                aria-expanded={pausedOpen}
                onClick={() => setPausedOpen((value) => !value)}
              >
                <ChevronDownIcon
                  aria-hidden
                  strokeWidth={1.5}
                  className={cn(
                    "size-3.5 shrink-0 transition-transform",
                    !pausedOpen && "-rotate-90",
                  )}
                />
                <span className="truncate text-2xs">
                  {gt`Paused supervision (${{ count: fleet.pausedRows.length }})`}
                </span>
              </ThreadDetailsControl>
              {pausedOpen ? (
                <ul className="flex flex-col gap-0.5">
                  {fleet.pausedRows.map((row) => (
                    <li
                      key={row.id}
                      className="flex min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.08]"
                    >
                      <div className="flex min-w-0 flex-1 flex-col">
                        <button
                          type="button"
                          data-privacy="title"
                          onClick={() => onOpenThread(row.id)}
                          className="min-w-0 cursor-pointer truncate text-left text-xs font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          {row.title}
                        </button>
                        {row.projectTitle !== null ? (
                          <span
                            data-privacy="project"
                            className="truncate font-mono text-2xs text-muted-foreground"
                          >
                            {row.projectIsScratch === true ? gt`No project` : row.projectTitle}
                          </span>
                        ) : null}
                      </div>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busyKey !== null || !canManageSupervision}
                        onClick={() => void setSupervision(row.id, "resume", `${row.id}:resume`)}
                      >
                        {busyKey === `${row.id}:resume` ? <Spinner size="xs" /> : null}
                        {gt`Resume`}
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          ) : null}
        </div>
      </div>

      <MissionTodoDock
        environmentId={environmentId}
        todos={fleet.todos}
        todoProject={todoProject}
        projects={projects}
        workItemsSupported={workItemsSupported}
        onOpenLedger={onOpenLedger}
        onOpenWorkItem={openWorkItem}
        onRefreshWorkItems={refreshWorkItems}
        onHandoffStarted={onHandoffStarted}
      />
    </div>
  );
}

function FleetLaneGoal({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const laneQuery = useEnvironmentQuery(
    serverEnvironment.botLaneRead({ environmentId, input: { threadId } }),
  );
  const contract = parseLaneContract(laneQuery.data?.content ?? null);
  const goal = contractLinePreview(contract.goal);
  if (goal === null) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-2xs font-medium text-muted-foreground">{gt`Supervision goal`}</span>
      <p data-privacy="message" className="text-xs leading-relaxed break-words text-foreground/90">
        {goal}
      </p>
    </div>
  );
}

function MissionTodoDock({
  environmentId,
  todos,
  todoProject,
  projects,
  workItemsSupported,
  onOpenLedger,
  onOpenWorkItem,
  onRefreshWorkItems,
  onHandoffStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly todos: ReadonlyArray<WorkItemSummary>;
  readonly todoProject: MissionTodoProject | null;
  readonly projects: ReadonlyArray<MissionProject>;
  readonly workItemsSupported: boolean;
  readonly onOpenLedger: () => void;
  readonly onOpenWorkItem: (item: WorkItemSummary) => void;
  readonly onRefreshWorkItems: () => void;
  readonly onHandoffStarted?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [todoTitle, setTodoTitle] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const canMutateWorkItem = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId),
  );
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem, { reportFailure: false });

  const createTodo = async () => {
    const title = todoTitle.trim();
    if (!title || todoProject === null || !canMutateWorkItem || busyKey !== null) return;
    setBusyKey("create");
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "create",
        commandId: CommandId.make(randomUUID()),
        projectId: todoProject.id,
        title: title.slice(0, 300),
        description: "",
        constraints: [],
        acceptanceCriteria: [],
        priority: "P2",
        sources: [],
      },
    });
    setBusyKey(null);
    if (result._tag === "Success") {
      setTodoTitle("");
      onRefreshWorkItems();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not add the todo`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const archiveTodo = async (item: WorkItemSummary) => {
    if (!canMutateWorkItem || busyKey !== null) return;
    setBusyKey(`${item.id}:archive`);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "archive",
        commandId: CommandId.make(randomUUID()),
        id: item.id,
        expectedVersion: item.version,
        archived: true,
      },
    });
    setBusyKey(null);
    if (result._tag === "Success") {
      onRefreshWorkItems();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not archive the todo`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const startThreadForTodo = (item: WorkItemSummary) => {
    const projectTitle =
      projects.find(
        (project) => project.environmentId === environmentId && project.id === item.projectId,
      )?.title ?? undefined;
    const prompt = buildBotWorkItemPrompt(
      {
        title: item.title,
        workItemId: item.id,
        projectTitle,
        intent: "implement",
      },
      m,
    );
    queueBotHandoff(environmentId, prompt);
    onHandoffStarted?.();
  };

  const inputDisabled =
    !workItemsSupported || !canMutateWorkItem || todoProject === null || busyKey !== null;

  return (
    <section
      aria-label={gt`To do`}
      className="flex shrink-0 flex-col gap-1.5 border-t border-border/65 px-2 pt-2 pb-2.5"
    >
      <div className="flex min-h-8 min-w-0 items-center justify-between gap-2 px-2.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <h3 className="text-2xs font-medium text-muted-foreground">{gt`To do`}</h3>
          <span className="text-2xs tabular-nums text-muted-foreground/80">{todos.length}</span>
        </span>
        <ThreadDetailsControl part="meta" onClick={onOpenLedger}>
          {gt`Full ledger`}
        </ThreadDetailsControl>
      </div>
      <div className="flex min-w-0 items-center gap-1.5 px-2">
        <Input
          size="sm"
          value={todoTitle}
          disabled={inputDisabled}
          maxLength={300}
          placeholder={
            todoProject === null
              ? gt`Add a project to create a todo`
              : gt`Add a todo and press Enter…`
          }
          aria-label={gt`New todo`}
          onChange={(event) => setTodoTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void createTodo();
          }}
          className="min-w-0 flex-1"
        />
        {busyKey === "create" ? <Spinner size="xs" /> : null}
      </div>
      {todos.length === 0 ? (
        <p className="px-2.5 py-1 text-2xs text-muted-foreground">{gt`No open todos.`}</p>
      ) : (
        <div className="flex max-h-36 flex-col gap-0.5 overflow-y-auto">
          {todos.map((todo) => (
            <div
              key={todo.id}
              className="flex min-h-8 min-w-0 items-center gap-1.5 rounded-lg px-2.5 transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.08]"
            >
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-muted-foreground/60" />
              <button
                type="button"
                data-privacy="title"
                onClick={() => onOpenWorkItem(todo)}
                className="min-w-0 flex-1 cursor-pointer truncate text-left text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {todo.title}
              </button>
              <ThreadDetailsControl part="meta" onClick={() => startThreadForTodo(todo)}>
                {gt`Start thread`}
              </ThreadDetailsControl>
              <ThreadDetailsControl
                part="icon"
                aria-label={gt`Archive`}
                disabled={!canMutateWorkItem || busyKey !== null}
                onClick={() => void archiveTodo(todo)}
              >
                {busyKey === `${todo.id}:archive` ? (
                  <Spinner size="xs" />
                ) : (
                  <CheckIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                )}
              </ThreadDetailsControl>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
