import {
  BOT_ROUTER_INBOX_KIND_LABELS,
  type BotRouterUpdateGroup,
} from "@t3tools/client-runtime/bot-inbox";
import { partitionBotLedgerItems } from "@t3tools/client-runtime/bot-ledger";
import type {
  BotRouterInboxItem,
  EnvironmentId,
  ProjectId,
  ThreadId,
  WorkItemSummary,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import type { BotInboxActions } from "./useBotInboxActions";

const EMPTY_WORK_ITEMS: readonly WorkItemSummary[] = [];
const MAX_ACTIVE_WORK_ROWS = 5;

function isSafeHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function TrackerPill({ tracker }: { readonly tracker: string }) {
  const gt = useGT();
  const label = tracker === "meituan" ? gt`ONES` : tracker === "github" ? gt`GitHub` : tracker;
  return (
    <span className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-2xs font-medium text-secondary-foreground">
      {label}
    </span>
  );
}

function BucketHeader({
  dot,
  label,
  count,
  expanded,
  onToggle,
  trailing,
}: {
  readonly dot: ReactNode;
  readonly label: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly trailing?: ReactNode;
}) {
  return (
    <div className="flex min-h-7 items-center justify-between gap-2 px-1">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md py-1 text-left text-xs font-medium text-foreground outline-none hover:text-foreground/85 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-muted-foreground transition-transform",
            !expanded && "-rotate-90",
          )}
        />
        {dot}
        <span className="min-w-0 truncate">{label}</span>
        <span className="shrink-0 text-2xs font-normal tabular-nums text-muted-foreground">
          {count}
        </span>
      </button>
      {trailing ? <div className="flex shrink-0 items-center gap-1">{trailing}</div> : null}
    </div>
  );
}

function CompactDecisionCard({
  item,
  inbox,
  highlighted,
  onOpenLane,
}: {
  readonly item: BotRouterInboxItem;
  readonly inbox: BotInboxActions;
  readonly highlighted: boolean;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [triageExpanded, setTriageExpanded] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | undefined>(undefined);
  const triage = item.kind === "triage_proposal" ? item.triage : undefined;
  const delivery = item.delivery;
  const candidateProjects = triage?.candidateProjects;
  const hasProjectChoices = candidateProjects !== undefined && candidateProjects.length > 1;
  const selectedCandidate = candidateProjects?.find(
    (candidate) => candidate.projectId === selectedProjectId,
  );
  const activeProjectId = selectedCandidate?.projectId ?? triage?.projectId;
  const activeProjectTitle = selectedCandidate?.projectTitle ?? triage?.projectTitle;
  const projectOverride =
    hasProjectChoices && activeProjectId !== undefined ? { projectId: activeProjectId } : undefined;
  const matchedThread = triage?.matchedThread;
  const activeAction = inbox.busyByItemId[item.id];
  const anyBusy = activeAction !== undefined;
  const primaryOptions =
    activeProjectId === undefined
      ? projectOverride
      : projectOverride !== undefined
        ? { ...projectOverride, selectedProjectId: activeProjectId }
        : { selectedProjectId: activeProjectId };
  const primary = inbox.resolvePrimaryAction(item, primaryOptions);
  const laneThreadId = item.laneThreadId;
  const targetThreadId = item.targetThreadId;
  const laneExists = laneThreadId !== null && inbox.existingLaneIds.has(String(laneThreadId));
  const showOpenThread =
    item.kind !== "triage_proposal" &&
    item.kind !== "delivery_attention" &&
    targetThreadId !== null;
  const showOpenLane = item.kind !== "delivery_attention" && laneExists;
  const awaitingPlanBody =
    delivery?.reason === "awaiting_plan"
      ? delivery.activeMcmThreadId !== undefined
        ? gt`An MCM plan session is running for #${{ issueId: delivery.issueId }}; open the session or skip release to finish.`
        : delivery.changedServices === 1
          ? gt`All required pull requests for #${{ issueId: delivery.issueId }} are merged; create an MCM plan for 1 changed service or skip release to finish.`
          : gt`All required pull requests for #${{ issueId: delivery.issueId }} are merged; create an MCM plan for ${{ count: delivery.changedServices }} changed services or skip release to finish.`
      : null;
  const summaryBody = awaitingPlanBody ?? item.summary;
  const canDismissItem =
    inbox.permissions.canDismiss &&
    item.kind !== "delivery_attention" &&
    item.kind !== "triage_proposal";
  const showRefreshInMenu =
    delivery !== undefined &&
    delivery.canRefreshDelivery &&
    inbox.permissions.canRefreshDelivery &&
    !(primary !== null && primary.kind === "refresh_delivery");
  const hasTriageOverflow = triage !== undefined && inbox.permissions.canActOnTriage;
  const hasOverflowMenu =
    hasTriageOverflow || showRefreshInMenu || (showOpenThread && showOpenLane);

  const urgencyDotClass =
    item.kind === "watchdog_circuit_open"
      ? "bg-destructive"
      : item.kind === "watchdog_confirmation" ||
          item.kind === "lane_attention" ||
          item.kind === "approval" ||
          item.kind === "user_input"
        ? "bg-warning"
        : "bg-primary";

  return (
    <article
      data-bot-inbox-card-id={item.id}
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border border-border/80 bg-background/60 p-2.5 transition-colors",
        highlighted && "border-primary/60 bg-accent/40",
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-2xs text-muted-foreground">
        <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", urgencyDotClass)} />
        {triage !== undefined ? (
          <TrackerPill tracker={triage.tracker} />
        ) : delivery !== undefined ? (
          <TrackerPill tracker={delivery.provider} />
        ) : null}
        <span className="shrink-0 font-medium">{m(BOT_ROUTER_INBOX_KIND_LABELS[item.kind])}</span>
        {triage !== undefined ? (
          isSafeHttpUrl(triage.issueUrl) ? (
            <a
              href={triage.issueUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex shrink-0 items-center gap-0.5 font-mono text-2xs font-medium text-foreground hover:underline"
            >
              <span data-privacy="title">{triage.displayKey}</span>
              <ExternalLinkIcon aria-hidden strokeWidth={1.5} className="size-2.5" />
            </a>
          ) : (
            <span
              data-privacy="title"
              className="shrink-0 font-mono text-2xs font-medium text-foreground"
            >
              {triage.displayKey}
            </span>
          )
        ) : null}
        {delivery !== undefined ? (
          <>
            <span data-privacy="title" className="shrink-0 font-mono text-2xs text-foreground">
              #{delivery.issueId}
            </span>
            <span className="shrink-0 tabular-nums">
              {gt`PR`} {delivery.mergedPullRequests}/{delivery.requiredPullRequests}
              {delivery.provider === "meituan"
                ? ` · ${gt`Services`} ${delivery.releasedServices}/${delivery.changedServices}`
                : ""}
            </span>
          </>
        ) : null}
        {triage !== undefined ? (
          hasProjectChoices && inbox.permissions.canActOnTriage ? (
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="ghost-muted" disabled={anyBusy} />}>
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
                      key={String(candidate.projectId)}
                      disabled={anyBusy}
                      onClick={() => setSelectedProjectId(candidate.projectId)}
                    >
                      {selected ? (
                        <CheckIcon aria-hidden />
                      ) : (
                        <span aria-hidden className="size-3.5 shrink-0" />
                      )}
                      <MenuItemLabel data-privacy="project">{candidate.projectTitle}</MenuItemLabel>
                    </MenuItem>
                  );
                })}
              </MenuPopup>
            </Menu>
          ) : (
            <span
              data-privacy="project"
              className="min-w-0 max-w-40 shrink-0 truncate text-2xs text-muted-foreground"
            >
              {activeProjectTitle ?? triage.projectTitle}
            </span>
          )
        ) : null}
      </div>

      <h4
        data-privacy="title"
        className="break-words text-xs font-semibold leading-snug text-foreground"
      >
        {item.targetTitle}
      </h4>

      {triage !== undefined ? (
        triageExpanded ? (
          <div className="grid grid-cols-[3.25rem_minmax(0,1fr)] gap-x-2 gap-y-1 rounded-md bg-muted/50 px-2 py-1.5 text-2xs leading-relaxed">
            <span className="font-medium text-muted-foreground">{gt`Problem`}</span>
            <span data-privacy="message" className="min-w-0 break-words text-foreground/90">
              {triage.problemSummary}
            </span>
            <span className="font-medium text-muted-foreground">
              {gt({ context: "triage summary label for suspected code files" })`Files`}
            </span>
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
                <span className="font-medium text-muted-foreground">
                  {gt({ context: "triage summary label for missing information" })`Missing`}
                </span>
                <span data-privacy="message" className="min-w-0 break-words text-foreground/90">
                  {triage.missingInfo}
                </span>
              </>
            )}
            {matchedThread !== undefined ? (
              <>
                <span className="font-medium text-muted-foreground">
                  {gt({
                    context: "triage summary label for the active thread that matches the issue",
                  })`Thread`}
                </span>
                <span data-privacy="title" className="min-w-0 break-words text-foreground/90">
                  {matchedThread.title}
                </span>
                {matchedThread.branch !== null && matchedThread.branch.trim() !== "" ? (
                  <>
                    <span className="font-medium text-muted-foreground">
                      {gt({ context: "triage summary label for a git branch" })`Branch`}
                    </span>
                    <span className="min-w-0 break-words font-mono text-foreground/90">
                      {matchedThread.branch}
                    </span>
                  </>
                ) : null}
                {matchedThread.reason !== undefined && matchedThread.reason.trim() !== "" ? (
                  <>
                    <span className="font-medium text-muted-foreground">
                      {gt({
                        context: "triage summary label for why an active thread matched",
                      })`Reason`}
                    </span>
                    <span className="min-w-0 break-words text-foreground/90">
                      {matchedThread.reason}
                    </span>
                  </>
                ) : null}
              </>
            ) : null}
          </div>
        ) : (
          <p
            data-privacy="message"
            className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground"
          >
            {triage.problemSummary}
          </p>
        )
      ) : summaryBody.trim() === "" ? null : (
        <p
          data-privacy="title"
          className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground"
        >
          {summaryBody}
        </p>
      )}

      {matchedThread !== undefined && !triageExpanded ? (
        <div className="flex min-w-0 flex-col gap-0.5 overflow-hidden rounded-md bg-muted/50 px-2 py-1.5 text-2xs">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 font-medium text-muted-foreground">{gt`Active thread`}</span>
            <span data-privacy="title" className="min-w-0 flex-1 truncate text-foreground">
              {matchedThread.title}
            </span>
          </div>
          {hasProjectChoices ||
          (matchedThread.branch !== null && matchedThread.branch.trim() !== "") ? (
            <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
              {hasProjectChoices ? (
                <span data-privacy="project" className="max-w-[45%] shrink-0 truncate">
                  {matchedThread.projectTitle}
                </span>
              ) : null}
              {matchedThread.branch !== null && matchedThread.branch.trim() !== "" ? (
                <span className="min-w-0 flex-1 truncate font-mono">{matchedThread.branch}</span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {primary !== null ? (
          <Button size="xs" variant="default" disabled={primary.disabled} onClick={primary.run}>
            {primary.busy ? <Spinner size="xs" /> : null}
            {primary.label}
          </Button>
        ) : null}
        {delivery !== undefined &&
        delivery.canSkipRelease === true &&
        inbox.permissions.canSkipRelease &&
        inbox.permissions.canRefreshDelivery ? (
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
        {triage !== undefined ? (
          <Button
            size="xs"
            variant="outline"
            aria-expanded={triageExpanded}
            onClick={() => setTriageExpanded((value) => !value)}
          >
            {triageExpanded ? gt`Hide details` : gt`Details`}
          </Button>
        ) : null}
        {delivery !== undefined ? (
          <Button size="xs" variant="outline" onClick={() => inbox.viewRequirement(item)}>
            {gt`View requirement`}
          </Button>
        ) : null}
        {showOpenThread ? (
          <Button size="xs" variant="outline" onClick={() => inbox.openThread(targetThreadId)}>
            {gt`Open thread`}
          </Button>
        ) : null}
        {showOpenLane && !showOpenThread ? (
          <Button size="xs" variant="outline" onClick={() => onOpenLane(laneThreadId)}>
            {gt`Open supervision`}
          </Button>
        ) : null}
        {canDismissItem ? (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={anyBusy}
            onClick={() => void inbox.dismiss(item)}
          >
            {activeAction === "dismiss" ? <Spinner size="xs" /> : null}
            {gt`Dismiss`}
          </Button>
        ) : null}
        {hasOverflowMenu ? (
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
              {hasTriageOverflow ? (
                <>
                  {matchedThread !== undefined && primary?.kind !== "start_lane" ? (
                    <MenuItem
                      disabled={anyBusy}
                      onClick={() =>
                        void inbox.runTriageAction(item, "start_lane", projectOverride)
                      }
                    >
                      {gt`Start new thread`}
                    </MenuItem>
                  ) : null}
                  <MenuItem
                    disabled={anyBusy}
                    onClick={() => void inbox.runTriageAction(item, "clarify")}
                  >
                    {gt`Clarify`}
                  </MenuItem>
                  <MenuItem
                    disabled={anyBusy}
                    onClick={() => void inbox.runTriageAction(item, "add_todo", projectOverride)}
                  >
                    {gt`Save to To do`}
                  </MenuItem>
                  <MenuItem
                    disabled={anyBusy}
                    onClick={() => void inbox.runTriageAction(item, "ignore")}
                  >
                    {gt`Ignore`}
                  </MenuItem>
                </>
              ) : null}
              {showRefreshInMenu ? (
                <MenuItem disabled={anyBusy} onClick={() => void inbox.refreshDeliveryStatus(item)}>
                  {gt`Refresh delivery`}
                </MenuItem>
              ) : null}
              {showOpenThread && showOpenLane ? (
                <MenuItem onClick={() => onOpenLane(laneThreadId)}>{gt`Open supervision`}</MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        ) : null}
      </div>
    </article>
  );
}

function UpdateGroupRow({
  group,
  inbox,
  highlighted,
  onOpenLane,
}: {
  readonly group: BotRouterUpdateGroup;
  readonly inbox: BotInboxActions;
  readonly highlighted: boolean;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  const gt = useGT();
  const busy = inbox.busyGroupKeys.has(group.key) || inbox.clearingAllUpdates;
  const laneExists =
    group.laneThreadId !== null && inbox.existingLaneIds.has(String(group.laneThreadId));
  const canOpen = group.targetThreadId !== null || laneExists;
  const openTarget = () => {
    if (group.targetThreadId !== null) {
      inbox.openThread(group.targetThreadId);
      return;
    }
    if (laneExists && group.laneThreadId !== null) {
      onOpenLane(group.laneThreadId);
    }
  };

  const parts = [
    group.milestoneCount > 0
      ? gt`${plural(
          { count: group.milestoneCount },
          {
            "=1": "Milestone ready",
            other: part`${{ count: group.milestoneCount }} milestones ready`,
          },
        )}`
      : null,
    group.mentionCount > 0
      ? gt`${plural(
          { count: group.mentionCount },
          {
            "=1": "Mentioned",
            other: part`${{ count: group.mentionCount }} mentions`,
          },
        )}`
      : null,
  ].filter((entry): entry is string => entry !== null);

  return (
    <div
      data-bot-update-group-key={group.key}
      className={cn(
        "flex items-center gap-2 rounded-lg border border-border/70 bg-secondary/40 px-2.5 py-1.5 transition-colors hover:bg-accent/50",
        highlighted && "border-primary/60 bg-accent/40",
      )}
    >
      <button
        type="button"
        disabled={!canOpen}
        onClick={openTarget}
        className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left outline-none disabled:cursor-default"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            data-privacy="title"
            className="min-w-0 truncate text-xs font-medium text-foreground"
          >
            {group.targetTitle}
          </span>
          {group.items.length > 1 ? (
            <span className="shrink-0 rounded-full border border-border bg-card px-1.5 text-3xs font-semibold tabular-nums text-foreground">
              ×{group.items.length}
            </span>
          ) : null}
        </div>
        <span className="truncate text-2xs text-muted-foreground">{parts.join(" · ")}</span>
      </button>
      {inbox.permissions.canDismiss ? (
        <SharedTooltipTrigger
          label={gt`Dismiss`}
          side="left"
          render={
            <Button
              size="icon-micro"
              variant="ghost-muted"
              disabled={busy}
              aria-label={gt`Dismiss ${{ title: group.targetTitle }}`}
              onClick={() => void inbox.dismissGroup(group)}
            >
              {busy ? <Spinner size="xs" /> : <XIcon className="size-3" aria-hidden />}
            </Button>
          }
        />
      ) : null}
    </div>
  );
}

export function BotInboxPanel({
  environmentId,
  inbox,
  isLoading = false,
  error = null,
  onRetry,
  highlightedItemId,
  onOpenLane,
  onOpenLedger,
}: {
  readonly environmentId: EnvironmentId;
  readonly inbox: BotInboxActions;
  readonly isLoading?: boolean | undefined;
  readonly error?: string | null | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly highlightedItemId?: string | null | undefined;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
  readonly onOpenLedger: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const serverConfig = useServerConfigs().get(environmentId);
  const workItemsSupported = serverConfig?.workItems === true;
  const workItemsQuery = useEnvironmentQuery(
    workItemsSupported
      ? serverEnvironment.workItemsLive({ environmentId, input: { limit: 50 } })
      : null,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- advances the 30-day ledger staleness cutoff while the panel stays open across days
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);
  const ledger = partitionBotLedgerItems(workItemsQuery.data?.items ?? EMPTY_WORK_ITEMS, {
    nowMs,
    includeHistory: false,
  });

  const [needsYouExpanded, setNeedsYouExpanded] = useState(true);
  const [updatesExpanded, setUpdatesExpanded] = useState(true);
  const [activeWorkExpanded, setActiveWorkExpanded] = useState(false);
  const [handledExpanded, setHandledExpanded] = useState(false);

  const { needsYou, updates } = inbox.buckets;
  const openCount = needsYou.length + updates.length;
  const activeWorkCount = ledger.activeDeliveries.length + ledger.todos.length;
  const handledCount = inbox.settledReceipts.length;
  const failure = error ?? null;

  const openWorkItemInLedger = (item: WorkItemSummary) => {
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
    <ThreadDetailsSection
      headingId="bot-details-inbox-heading"
      title={gt`Inbox & work items`}
      data-bot-inbox-panel
      actions={
        <div className="flex items-center gap-1.5">
          {openCount > 0 ? (
            <span className="text-2xs font-medium tabular-nums text-muted-foreground">
              {gt`${plural(
                { count: openCount },
                {
                  one: part`${{ count: openCount }} open`,
                  other: part`${{ count: openCount }} open`,
                },
              )}`}
            </span>
          ) : null}
          <Button size="micro" variant="ghost-muted" onClick={onOpenLedger}>
            {gt`Ledger`}
            <ArrowUpRightIcon className="size-3" aria-hidden />
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-1.5 px-1.5">
        {isLoading ? (
          <p className="flex items-center gap-1.5 px-1.5 py-1 text-xs text-muted-foreground">
            <Spinner size="xs" />
            {gt`Loading inbox…`}
          </p>
        ) : failure !== null ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 px-1.5 py-1 text-xs"
          >
            <span className="min-w-0 break-words text-destructive-foreground">
              {failure.trim() === "" ? gt`Could not load the inbox.` : failure}
            </span>
            {onRetry !== undefined ? (
              <Button size="xs" variant="outline" onClick={onRetry}>
                {gt`Retry`}
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            {needsYou.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                <BucketHeader
                  dot={<span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />}
                  label={gt`Needs your call`}
                  count={needsYou.length}
                  expanded={needsYouExpanded}
                  onToggle={() => setNeedsYouExpanded((value) => !value)}
                />
                {needsYouExpanded ? (
                  <div className="flex flex-col gap-1.5">
                    {needsYou.map((item) => (
                      <CompactDecisionCard
                        key={item.id}
                        item={item}
                        inbox={inbox}
                        highlighted={highlightedItemId === item.id}
                        onOpenLane={onOpenLane}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {updates.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                <BucketHeader
                  dot={
                    <span
                      aria-hidden
                      className="size-1.5 shrink-0 rounded-full bg-muted-foreground/55"
                    />
                  }
                  label={gt({ context: "bot inbox low-priority notifications bucket" })`Updates`}
                  count={updates.length}
                  expanded={updatesExpanded}
                  onToggle={() => setUpdatesExpanded((value) => !value)}
                  trailing={
                    inbox.permissions.canDismiss ? (
                      <Button
                        size="micro"
                        variant="ghost-muted"
                        disabled={inbox.clearingAllUpdates}
                        onClick={() => void inbox.dismissAllUpdates()}
                      >
                        {inbox.clearingAllUpdates ? <Spinner size="xs" /> : null}
                        {gt`Clear all`}
                      </Button>
                    ) : null
                  }
                />
                {updatesExpanded ? (
                  <div className="flex flex-col gap-1.5">
                    {updates.map((group) => (
                      <UpdateGroupRow
                        key={group.key}
                        group={group}
                        inbox={inbox}
                        highlighted={
                          highlightedItemId != null && group.itemIds.includes(highlightedItemId)
                        }
                        onOpenLane={onOpenLane}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {activeWorkCount > 0 ? (
              <div className="flex flex-col gap-1">
                <BucketHeader
                  dot={<span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />}
                  label={gt`Active work`}
                  count={activeWorkCount}
                  expanded={activeWorkExpanded}
                  onToggle={() => setActiveWorkExpanded((value) => !value)}
                />
                {activeWorkExpanded ? (
                  <div className="flex flex-col gap-1">
                    {ledger.activeDeliveries.slice(0, MAX_ACTIVE_WORK_ROWS).map(({ item }) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => openWorkItemInLedger(item)}
                        className="flex min-w-0 cursor-pointer flex-col gap-0.5 rounded-lg border border-border/70 bg-background/50 px-2.5 py-1.5 text-left transition-colors hover:bg-accent/50"
                      >
                        <span
                          data-privacy="title"
                          className="min-w-0 truncate text-xs font-medium text-foreground"
                        >
                          {item.title}
                        </span>
                        {item.deliverySummary ? (
                          <span className="truncate text-2xs tabular-nums text-muted-foreground">
                            {gt`PR`} {item.deliverySummary.mergedPullRequests}/
                            {item.deliverySummary.requiredPullRequests}
                            {item.issue?.provider === "meituan"
                              ? ` · ${gt`Services`} ${item.deliverySummary.releasedServices}/${item.deliverySummary.changedServices}`
                              : ""}
                          </span>
                        ) : null}
                      </button>
                    ))}
                    {ledger.todos
                      .slice(0, Math.max(0, MAX_ACTIVE_WORK_ROWS - ledger.activeDeliveries.length))
                      .map((todo) => (
                        <button
                          key={todo.id}
                          type="button"
                          onClick={() => openWorkItemInLedger(todo)}
                          className="flex min-w-0 cursor-pointer flex-col gap-0.5 rounded-lg border border-border/70 bg-background/50 px-2.5 py-1.5 text-left transition-colors hover:bg-accent/50"
                        >
                          <span
                            data-privacy="title"
                            className="min-w-0 truncate text-xs font-medium text-foreground"
                          >
                            {todo.title}
                          </span>
                          <span className="truncate text-2xs text-muted-foreground">{gt`To do`}</span>
                        </button>
                      ))}
                    {activeWorkCount > MAX_ACTIVE_WORK_ROWS ? (
                      <Button size="micro" variant="ghost-muted" onClick={onOpenLedger}>
                        {gt`View all in Ledger`}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {handledCount > 0 ? (
              <div className="flex flex-col gap-1">
                <BucketHeader
                  dot={<CheckIcon className="size-3 shrink-0 text-success" aria-hidden />}
                  label={gt`Handled`}
                  count={handledCount}
                  expanded={handledExpanded}
                  onToggle={() => setHandledExpanded((value) => !value)}
                />
                {handledExpanded ? (
                  <div className="flex flex-col gap-1 px-1">
                    {inbox.settledReceipts.map((receipt) => (
                      <div
                        key={receipt.id}
                        className="flex items-center gap-1.5 py-0.5 text-2xs text-muted-foreground"
                      >
                        <CheckIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                        <span data-privacy="title" className="min-w-0 truncate">
                          <strong className="font-medium text-foreground">
                            {receipt.actionLabel}
                          </strong>{" "}
                          · {receipt.subject}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {openCount === 0 && activeWorkCount === 0 && handledCount === 0 ? (
              <p className="px-1.5 py-1 text-xs text-muted-foreground">{gt`All caught up.`}</p>
            ) : null}
          </>
        )}
      </div>
    </ThreadDetailsSection>
  );
}
