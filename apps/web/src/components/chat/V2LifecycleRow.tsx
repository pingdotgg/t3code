import { T, Var, msg, useGT, useMessages, type Msg } from "gt-react";
import { textDirection } from "~/textDirection";
import { runStopReasonLabel } from "@t3tools/client-runtime/contract-labels";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { AgentElapsed } from "./AgentElapsed";
import { projectedSubagentsToRuntime } from "@t3tools/client-runtime/state/subagentRuntime";
import { use, type ReactNode } from "react";
import { useThreadShell, useProject } from "../../state/entities";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { SideThreadsOpenContext, useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { BACKGROUND_WORK_TOOLTIP } from "./threadDetailsPanelStyles";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { scopeThreadRef, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { environmentThreadDetails } from "../../state/threads";
import {
  EMPTY_SERVER_PROVIDERS,
  providersIgnoringCheckedAtAtom,
  serverEnvironment,
} from "../../state/server";
import { MiddleTruncate } from "../ui/middle-truncate";
import ChatMarkdown from "../ChatMarkdown";
import { sliceThoughtPreviewSource } from "./TimelineWorkEntryRow.logic";
import * as DateTime from "effect/DateTime";
import { TimelineRowCtx } from "./timelineRowContext";
import { WorkLogButton, WorkLogRow } from "./WorkLog";
import {
  resolveHandoffEndpoints,
  type HandoffEndpoints,
  type HandoffTimelineRun,
  resolveModelSwitchLabel,
} from "@t3tools/client-runtime/handoff";
import {
  formatSubagentDisplayTitle,
  subagentCardDetail,
} from "@t3tools/client-runtime/state/subagent-display";
import { selectLatestSubagentsByChildThread } from "@t3tools/client-runtime/state/thread-relationships";
import type { ThreadId, EnvironmentId, NodeId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestrationV2ModelSwitch,
  OrchestrationV2Notification,
  OrchestrationV2ThreadReference,
  OrchestrationV2TurnItem,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  BotIcon,
  CheckIcon,
  XIcon,
  CircleStopIcon,
  ArrowRightLeftIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  EraserIcon,
  GitForkIcon,
  MessageSquareIcon,
} from "lucide-react";

import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  applyProviderInstanceSettings,
  brandProviderInstanceEntries,
  deriveProviderInstanceEntries,
  hasInstanceBadge,
  resolveProviderInstanceInitials,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { formatShortTimestamp } from "../../timestampFormat";
import { getTriggerDisplayModelName } from "./providerIconUtils";
import { ProviderInstanceIcon, providerTextColor } from "./ProviderInstanceIcon";
import { cn } from "~/lib/utils";
import { ThreadNameLink } from "./ThreadNameLink";
import { TimelineSystemDivider } from "./TimelineSystemDivider";
import { subagentResumedSince } from "./V2LifecycleRow.logic";
import { Button, InlineButton } from "../ui/button";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { T3Wordmark } from "../T3Wordmark";

export type { HandoffTimelineRun } from "@t3tools/client-runtime/handoff";

export function V2LifecycleRow(props: {
  readonly item: OrchestrationV2TurnItem;
  readonly environmentId: EnvironmentId;
  readonly resourceSummary?: boolean | undefined;
  readonly runs: ReadonlyArray<HandoffTimelineRun>;
  readonly onRetryWorkspacePreparation?: (() => void) | undefined;
  /** The thread whose agent stopped the run, when a person did not. */
  readonly stoppedBy?: OrchestrationV2ThreadReference | undefined;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
}) {
  const { item } = props;
  const gt = useGT();
  const m = useMessages();
  const canOpenThreads = use(SideThreadsOpenContext);
  if (item.type === "run_interrupt_result") {
    const reason = runStopReasonLabel(item.message, m);
    return (
      <WorkLogRow
        wrapLabel
        icon={
          <span className="flex size-4 items-center justify-center text-icon-muted">
            <CircleStopIcon aria-hidden className="block size-4 shrink-0 stroke-2" />
          </span>
        }
        label={
          <span className="wrap-anywhere">
            {gt`Run interrupted`}
            {reason ? <span className="whitespace-pre-wrap opacity-70"> {reason}</span> : null}
            {props.stoppedBy ? (
              <>
                {" "}
                <ThreadNameLink
                  environmentId={props.environmentId}
                  reference={props.stoppedBy}
                  onOpenThread={props.onOpenThread}
                />
              </>
            ) : null}
          </span>
        }
        trailing={
          props.onRetryWorkspacePreparation ? (
            <Button size="xs" variant="outline" onClick={props.onRetryWorkspacePreparation}>
              <T>Retry</T>
            </Button>
          ) : null
        }
      />
    );
  }
  if (item.type === "handoff") {
    return (
      <EnvironmentHandoffRow
        environmentId={props.environmentId}
        endpoints={resolveHandoffEndpoints(item, props.runs)}
        failed={item.status === "failed"}
      />
    );
  }
  if (item.type === "fork") {
    const relatedThreadId = item.source.type === "run" ? item.source.threadId : item.targetThreadId;
    return (
      <TimelineSystemDivider
        label={item.source.type === "run" ? gt`Forked from conversation` : gt`Conversation fork`}
        icon={GitForkIcon}
        {...(canOpenThreads
          ? {
              actionLabel:
                item.source.type === "run" ? gt`Open source conversation` : gt`Open fork`,
              onAction: () => props.onOpenThread(relatedThreadId),
            }
          : {})}
      />
    );
  }
  if (item.type === "thread_created") {
    if (props.resourceSummary) {
      return (
        <div
          data-v2-item-type={item.type}
          className="flex min-w-0 items-center gap-3 rounded-lg border border-border/60 p-3"
        >
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/60">
            <MessageSquareIcon className="size-4 text-secondary-label" aria-hidden />
          </span>
          <span
            className="min-w-0 flex-1 truncate text-sm font-medium"
            dir={item.title ? textDirection(item.title) : undefined}
          >
            {item.title ?? gt`Created thread`}
          </span>
          {canOpenThreads ? (
            <Button
              size="xs"
              variant="outline"
              aria-label={
                item.title != null ? gt`Open ${{ title: item.title }}` : gt`Open created thread`
              }
              onClick={() => props.onOpenThread(item.targetThreadId)}
            >
              <T>Open chat</T>
            </Button>
          ) : null}
        </div>
      );
    }
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<T3Wordmark className="size-4 text-icon-muted" aria-hidden />}
        label={
          item.title ? (
            <T>
              Created thread · <Var>{item.title}</Var>
            </T>
          ) : (
            <T>Created thread</T>
          )
        }
        trailing={
          canOpenThreads ? (
            <InlineButton
              aria-label={
                item.title != null ? gt`Open ${{ title: item.title }}` : gt`Open created thread`
              }
              onClick={() => props.onOpenThread(item.targetThreadId)}
            >
              <T>Open chat</T>
            </InlineButton>
          ) : null
        }
      />
    );
  }
  if (item.type === "subagent") {
    return (
      <SubagentTurnItemLink
        parentRef={scopeThreadRef(props.environmentId, item.threadId)}
        item={item}
        onOpenThread={props.onOpenThread}
      />
    );
  }
  return null;
}

const STATUS_VISUALS: Record<
  OrchestrationV2TurnItem["status"],
  { dotClass: string; label: string | Msg }
> = {
  pending: { dotClass: "bg-info", label: msg({ context: "subagent status" })`Queued` },
  running: { dotClass: "bg-info", label: msg({ context: "subagent status" })`Running` },
  waiting: { dotClass: "bg-info", label: msg({ context: "subagent status" })`Waiting` },
  idle: {
    dotClass: "bg-muted-foreground/50",
    label: msg({ context: "subagent status" })`Idle · resumable`,
  },
  completed: { dotClass: "bg-success", label: msg({ context: "subagent status" })`Completed` },
  failed: { dotClass: "bg-destructive", label: msg({ context: "subagent status" })`Failed` },
  cancelled: {
    dotClass: "bg-muted-foreground/60",
    label: msg({ context: "subagent status" })`Stopped`,
  },
  interrupted: {
    dotClass: "bg-muted-foreground/60",
    label: msg({ context: "subagent status" })`Stopped`,
  },
};

function subagentStatusVisual(status: OrchestrationV2TurnItem["status"]) {
  return STATUS_VISUALS[status];
}

const SETTLED_SUBAGENT_STATUSES = new Set<OrchestrationV2TurnItem["status"]>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

function isoOrNull(value: DateTime.Utc | null | undefined): string | null {
  return value ? DateTime.formatIso(value) : null;
}

function SubagentAvatar({
  driver,
  displayName,
  iconUrl,
  accentColor,
  badgeText,
  anyInstanceBadge,
  status,
  plain,
}: {
  driver?: ProviderDriverKind | undefined;
  displayName?: string | undefined;
  iconUrl?: string | undefined;
  accentColor?: string | undefined;
  badgeText: string | undefined;
  anyInstanceBadge: boolean;
  status?: OrchestrationV2TurnItem["status"] | undefined;
  plain?: boolean | undefined;
}) {
  const showBadge = badgeText !== undefined;
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center",
        // The inset keeps the logo where a centered 16px icon sits in the 24px timeline column.
        plain && showBadge ? "h-6 min-w-6 pl-1" : "size-6",
        !plain && "rounded-full border border-border/70 bg-muted ring-2 ring-background",
        // Room for the account tab, so the next stacked avatar does not cover it.
        driver && showBadge && !plain && "mr-5",
      )}
    >
      {driver ? (
        <ProviderInstanceIcon
          driverKind={driver}
          displayName={displayName ?? driver}
          accentColor={accentColor}
          acpRegistryIconUrl={iconUrl}
          showBadge={showBadge}
          badgeText={badgeText}
          badgePlacement={plain ? "inline" : "corner"}
          size="compact"
          className="z-auto"
          iconClassName={plain ? "size-4" : "size-3.5"}
          indicatorBackground={plain ? "var(--background)" : "var(--card)"}
        />
      ) : (
        <BotIcon className={plain ? "size-4 text-icon-muted" : "size-3.5 text-muted-foreground"} />
      )}
      {status ? (
        <span
          className={cn(
            "absolute -right-px size-2 rounded-full ring-2 ring-background",
            anyInstanceBadge ? "-top-px" : "-bottom-px",
            subagentStatusVisual(status).dotClass,
          )}
        />
      ) : null}
    </span>
  );
}

// Select strings; status pushes replace providers even when avatar fields are unchanged.
export function EnvironmentSubagentAvatar({
  environmentId,
  providerInstanceId,
  driver,
  remote,
  ...props
}: {
  environmentId: EnvironmentId;
  providerInstanceId: ProviderInstanceId;
  driver?: ProviderDriverKind | undefined;
  /** A task in a linked environment runs a provider instance there; its driver here is only a label. */
  remote?: OrchestrationV2RemoteTaskChild | undefined;
  status?: OrchestrationV2TurnItem["status"] | undefined;
  plain?: boolean | undefined;
}) {
  const providerEnvironmentId = remote?.environmentId ?? environmentId;
  const providersAtom = providersIgnoringCheckedAtAtom(providerEnvironmentId);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(providerEnvironmentId));
  const entries = (providers: ReadonlyArray<ServerProvider>) => {
    const derived = deriveProviderInstanceEntries(providers);
    return settings ? brandProviderInstanceEntries(derived, settings) : derived;
  };
  const providerDriver = useAtomValue(
    providersAtom,
    (providers) => providers.find((provider) => provider.instanceId === providerInstanceId)?.driver,
  );
  const displayName = useAtomValue(
    providersAtom,
    (providers) =>
      entries(providers).find((entry) => entry.instanceId === providerInstanceId)?.displayName,
  );
  const accentColor = useAtomValue(
    providersAtom,
    (providers) =>
      entries(providers).find((entry) => entry.instanceId === providerInstanceId)?.accentColor,
  );
  const badgeText = useAtomValue(providersAtom, (providers) => {
    const all = entries(providers);
    const entry = all.find((candidate) => candidate.instanceId === providerInstanceId);
    return entry && shouldShowInstanceBadge(entry, all)
      ? resolveProviderInstanceInitials(entry, all)
      : undefined;
  });
  const anyInstanceBadge = useAtomValue(providersAtom, (providers) =>
    hasInstanceBadge(entries(providers)),
  );
  const iconUrl = useAtomValue(
    providersAtom,
    (providers) =>
      providers.find((provider) => provider.instanceId === providerInstanceId)?.iconUrl,
  );
  return (
    <SubagentAvatar
      {...props}
      driver={providerDriver ?? (remote === undefined ? driver : undefined)}
      displayName={displayName}
      iconUrl={iconUrl}
      accentColor={accentColor}
      badgeText={badgeText}
      anyInstanceBadge={anyInstanceBadge}
    />
  );
}

const NOTIFICATION_OUTCOME_STATUS: Record<
  OrchestrationV2Notification["outcome"],
  OrchestrationV2TurnItem["status"] | null
> = {
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  updated: null,
  unknown: null,
};

const NOTIFICATION_OUTCOME_LABEL: Record<OrchestrationV2Notification["outcome"], string | Msg> = {
  completed: msg({ context: "subagent task outcome" })`Finished`,
  failed: msg({ context: "subagent task outcome" })`Failed`,
  cancelled: msg({ context: "subagent task outcome" })`Stopped`,
  updated: msg({ context: "subagent task outcome" })`Updated`,
  unknown: msg({ context: "subagent task outcome" })`Finished`,
};

export function SubagentNotificationLink(props: {
  readonly parentRef: ScopedThreadRef;
  readonly childThreadId: ThreadId;
  readonly taskIds?: ReadonlyArray<NodeId> | undefined;
  readonly outcome: OrchestrationV2Notification["outcome"];
  readonly createdAt: string;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
  readonly fallback: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  // Follow-up tasks share a child conversation; this notice reports a particular task result.
  const agent = useAtomValue(
    environmentThreadDetails.threadOutlineAtom(props.parentRef),
    (thread) =>
      // A resumed provider subagent has one record per run; the latest one started before this notice is meant.
      // The next run can start before a finish is announced, so a run that ended after the notice is not meant.
      (props.taskIds === undefined
        ? selectLatestSubagentsByChildThread(
            thread?.projection.subagents.filter(
              (agent) =>
                agent.origin === "provider_native" &&
                agent.childThreadId === props.childThreadId &&
                !subagentResumedSince(agent, props.createdAt) &&
                (NOTIFICATION_OUTCOME_STATUS[props.outcome] === null ||
                  agent.completedAt === null ||
                  DateTime.toEpochMillis(agent.completedAt) <= Date.parse(props.createdAt)),
            ) ?? [],
          ).get(props.childThreadId)
        : undefined) ??
      thread?.projection.subagents.find((agent) =>
        props.taskIds === undefined
          ? agent.childThreadId === props.childThreadId
          : props.taskIds.includes(agent.id),
      ) ??
      null,
  );
  if (agent === null) return props.fallback;
  const resumed =
    NOTIFICATION_OUTCOME_STATUS[props.outcome] !== null &&
    subagentResumedSince(agent, props.createdAt);
  return (
    <SubagentTimelineLink
      parentRef={props.parentRef}
      subagentId={agent.id}
      providerInstanceId={agent.providerInstanceId}
      origin={agent.origin}
      status={agent.status}
      driver={agent.driver}
      title={formatSubagentDisplayTitle(agent.title ?? gt`Subagent`)}
      result={agent.result}
      progress={agent.progress}
      startedAt={agent.startedAt}
      completedAt={agent.completedAt}
      threadId={props.childThreadId}
      onOpenThread={props.onOpenThread}
      {...(resumed
        ? {}
        : {
            event: {
              status: NOTIFICATION_OUTCOME_STATUS[props.outcome],
              label: m(NOTIFICATION_OUTCOME_LABEL[props.outcome]),
              timestamp: formatShortTimestamp(props.createdAt, props.timestampFormat),
            },
          })}
    />
  );
}

export function SubagentTurnItemLink({
  parentRef,
  item,
  onOpenThread,
  background,
}: {
  parentRef: ScopedThreadRef;
  item: Extract<OrchestrationV2TurnItem, { type: "subagent" }>;
  onOpenThread: Parameters<typeof SubagentTimelineLink>[0]["onOpenThread"];
  background?: {
    childThreadId: ThreadId | null | undefined;
    fallbackTitle: string;
    action: ReactNode;
    onOpen?: () => void;
  };
}) {
  const gt = useGT();
  return (
    <SubagentTimelineLink
      parentRef={parentRef}
      subagentId={item.subagentId}
      providerInstanceId={item.providerInstanceId}
      origin={item.origin}
      status={item.status}
      driver={item.driver}
      title={formatSubagentDisplayTitle(item.title || background?.fallbackTitle || gt`Subagent`)}
      result={item.result}
      progress={item.progress}
      startedAt={item.startedAt}
      completedAt={item.completedAt}
      threadId={background?.childThreadId ?? item.childThreadId}
      remote={item.remoteChild}
      onOpenThread={onOpenThread}
      background={background ? { ...background, prompt: item.prompt } : undefined}
    />
  );
}

const SUBAGENT_DETAIL_PREVIEW_MAX_LENGTH = 2_048;

function SubagentTimelineLink(props: {
  readonly background?:
    | {
        readonly prompt: string;
        readonly action: ReactNode;
        readonly onOpen?: (() => void) | undefined;
      }
    | undefined;
  readonly parentRef: ScopedThreadRef;
  readonly subagentId: NodeId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly driver: ProviderDriverKind;
  readonly title: string;
  readonly result: string | null;
  readonly progress: string | undefined;
  readonly status: OrchestrationV2TurnItem["status"];
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly threadId: ThreadId | null;
  /** The thread in a linked environment that runs this task, when it runs there. */
  readonly remote?: OrchestrationV2RemoteTaskChild | undefined;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
  readonly event?: {
    readonly status: OrchestrationV2TurnItem["status"] | null;
    readonly label: string;
    readonly timestamp: string;
  };
}) {
  const agent = useAtomValue(
    environmentThreadDetails.threadOutlineAtom(props.parentRef),
    (thread) => thread?.projection.subagents.find((agent) => agent.id === props.subagentId) ?? null,
  );
  const remote = props.remote ?? agent?.remoteChild;
  const gt = useGT();
  const m = useMessages();
  const threadId = props.threadId ?? agent?.childThreadId ?? null;
  // A task in a linked environment opens there, or read-only through this one.
  const remoteOpener = useLinkedThreadOpener(props.parentRef, remote, props.title);
  const trigger = useSideThreadTrigger();
  const canOpen = use(SideThreadsOpenContext);
  const open = !canOpen
    ? null
    : threadId !== null
      ? (intent: SideThreadOpenIntent) => props.onOpenThread(threadId, undefined, intent)
      : (remoteOpener?.open ?? null);
  // A task on a connected linked environment opens there, on the main screen only.
  const panel = threadId !== null || remoteOpener?.mode === "linked";
  const childRef =
    threadId !== null
      ? { environmentId: props.parentRef.environmentId, threadId }
      : remote
        ? { environmentId: remote.environmentId, threadId: remote.threadId }
        : null;
  const reference = childRef === null ? undefined : { ...childRef, title: props.title };
  const openOptions = { panel, ...(reference ? { reference } : {}) };
  const liveStatus = agent?.status ?? props.status;
  const status = props.event ? props.event.status : liveStatus;
  const timeline = use(TimelineRowCtx);
  const hideActivity = timeline?.stale && !props.event && isOrchestrationV2WorkActive(liveStatus);
  const request = !props.event && threadId ? timeline?.subagentRequests?.get(threadId) : undefined;
  const attention = request === "approval" ? gt`Needs approval` : request ? gt`Needs input` : null;
  const statusLabel = props.event?.label ?? attention ?? m(subagentStatusVisual(liveStatus).label);
  const result = (agent?.result ?? props.result)?.trim();
  const progress = (agent?.progress ?? props.progress)?.trim();
  const settled = SETTLED_SUBAGENT_STATUSES.has(status ?? liveStatus);
  const rawDetail = settled ? result || progress : progress || result;
  const detail = subagentCardDetail(rawDetail || props.background?.prompt.slice(0, 500));
  const failed = status === "failed";
  const timing = {
    status: liveStatus,
    startedAt: isoOrNull(agent?.startedAt ?? props.startedAt),
    completedAt: isoOrNull(agent?.completedAt ?? props.completedAt),
  };
  const tooltip = (
    <SubagentTimelineTooltip
      {...props}
      hideActivity={hideActivity}
      threadId={threadId}
      remote={remote}
      elapsed={
        agent ? (
          <AgentElapsed
            environmentId={props.parentRef.environmentId}
            agent={projectedSubagentsToRuntime([agent])[0]!}
          />
        ) : null
      }
      model={agent?.executedModel ?? agent?.model ?? null}
      modelSelection={agent?.modelSelection}
      status={liveStatus}
      result={agent?.result ?? props.result}
      progress={agent?.progress ?? props.progress}
    />
  );
  if (props.background) {
    const { action, onOpen } = props.background;
    const showDetail = detail && detail !== props.title;
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <ThreadDetailsControl
              part="backgroundAgent"
              data-v2-item-type="subagent"
              aria-label={open && !action ? `${gt`Open subagent`}: ${props.title}` : undefined}
              aria-description={statusLabel}
              {...(open
                ? trigger((intent) => {
                    onOpen?.();
                    open(intent);
                  }, openOptions)
                : { render: <div /> })}
            />
          }
        >
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span
              className={cn(
                "truncate text-xs font-normal text-muted-foreground transition-colors group-hover/subagent:text-foreground",
                showDetail && "sm:max-w-3/5 sm:shrink-0",
              )}
              dir={textDirection(props.title)}
            >
              {props.title}
            </span>
            {showDetail ? (
              <span
                dir="auto"
                className="truncate text-xs font-normal text-muted-foreground/60 max-sm:hidden"
              >
                {detail}
              </span>
            ) : null}
          </span>
          <span
            className={cn(
              "shrink-0 text-xs font-normal text-muted-foreground/70",
              failed && "text-destructive-foreground",
            )}
          >
            {open && action ? action : statusLabel}
          </span>
          {timing.startedAt ? (
            <span className="min-w-8 shrink-0 text-end text-xs font-normal text-muted-foreground/70 tabular-nums">
              <AgentElapsed environmentId={props.parentRef.environmentId} agent={timing} compact />
            </span>
          ) : null}
        </TooltipTrigger>
        <ThreadHoverCardPopup {...BACKGROUND_WORK_TOOLTIP}>{tooltip}</ThreadHoverCardPopup>
      </Tooltip>
    );
  }

  const row = {
    "data-v2-item-type": "subagent",
    "aria-description": hideActivity ? undefined : statusLabel,
    icon: (
      <EnvironmentSubagentAvatar
        environmentId={props.parentRef.environmentId}
        providerInstanceId={props.providerInstanceId}
        driver={props.driver}
        remote={remote}
        plain
      />
    ),
    label: (
      <span className="grid min-w-0 gap-0.5 py-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className="min-w-0 truncate font-medium text-foreground"
            dir={textDirection(props.title)}
          >
            {props.title}
          </span>
          {remote !== undefined ? (
            <span className="max-w-1/3 truncate text-xs text-muted-foreground">
              {gt`on ${{ environment: remote.label }}`}
            </span>
          ) : null}
          {open ? (
            <ArrowUpRightIcon
              aria-hidden
              className="size-3 shrink-0 text-muted-foreground/70 motion-safe:transition-transform motion-safe:group-hover/timeline-row:-translate-y-px motion-safe:group-hover/timeline-row:translate-x-px"
            />
          ) : null}
        </span>
        {attention ? (
          <span className="truncate text-xs text-warning-foreground">{attention}</span>
        ) : detail !== null && detail !== props.title && detail !== statusLabel ? (
          <span
            className={cn(
              "min-w-0 truncate text-xs text-muted-foreground",
              failed && "text-destructive-foreground",
            )}
          >
            {detail.includes("/") && !detail.includes(" ") ? (
              <MiddleTruncate value={detail} showTitle={false} className="flex" />
            ) : (
              <ChatMarkdown
                inline
                text={sliceThoughtPreviewSource(rawDetail ?? detail)}
                cwd={undefined}
                parseRawHtml={false}
                extensions={{
                  preview: {
                    fallback: detail,
                    maxLength: SUBAGENT_DETAIL_PREVIEW_MAX_LENGTH,
                    html: "text",
                  },
                }}
              />
            )}
          </span>
        ) : null}
      </span>
    ),
    trailing: hideActivity ? null : (
      <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground tabular-nums">
        {props.event ? (
          <>
            <span className={cn(failed && "text-destructive-foreground")}>{statusLabel}</span>
            {props.event.timestamp}
          </>
        ) : (
          <>
            <AgentElapsed environmentId={props.parentRef.environmentId} agent={timing} />
            {failed ? (
              <XIcon aria-hidden className="size-3.5 text-destructive" />
            ) : liveStatus === "completed" ? (
              <CheckIcon aria-hidden className="size-3.5 text-success" />
            ) : settled || liveStatus === "idle" ? (
              <CircleStopIcon aria-hidden className="size-3.5" />
            ) : (
              <Spinner size="sm" tone="muted" aria-label={statusLabel} />
            )}
          </>
        )}
      </span>
    ),
  };
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          open === null ? (
            <WorkLogRow {...row} tabIndex={0} />
          ) : (
            <WorkLogButton
              {...row}
              aria-label={gt`Open ${{ title: props.title }}`}
              {...trigger(open, openOptions)}
            />
          )
        }
      />
      <ThreadHoverCardPopup>{tooltip}</ThreadHoverCardPopup>
    </Tooltip>
  );
}

function SubagentTimelineTooltip(
  props: Parameters<typeof SubagentTimelineLink>[0] & {
    hideActivity: boolean;
    model: string | null;
    modelSelection: OrchestrationV2Subagent["modelSelection"];
    elapsed: ReactNode;
  },
) {
  const environmentId = props.parentRef.environmentId;
  // Read providers only in the open popup to avoid per-row subscriptions.
  const providers = useAtomValue(
    providersIgnoringCheckedAtAtom(props.remote?.environmentId ?? environmentId),
  );
  const parent = useThreadShell(props.parentRef)?.source;
  const childRef = props.threadId
    ? scopeThreadRef(environmentId, props.threadId)
    : props.remote
      ? scopeThreadRef(props.remote.environmentId, props.remote.threadId)
      : null;
  const child = useThreadShell(childRef)?.source;
  const modelSelection =
    props.modelSelection ??
    (props.origin === "app_owned" && !props.model?.trim() ? child?.modelSelection : undefined);
  const providerInstanceId = modelSelection?.instanceId ?? props.providerInstanceId;
  const parentProject = useProject(
    parent ? scopeProjectRef(environmentId, parent.projectId) : null,
  );
  const childProject = useProject(
    child && childRef ? scopeProjectRef(childRef.environmentId, child.projectId) : null,
  );
  return (
    <SubagentTooltipContent
      title={formatSubagentDisplayTitle(child?.title ?? props.title)}
      hideActivity={props.hideActivity}
      model={props.model}
      providerInstanceId={providerInstanceId}
      origin={props.origin}
      modelSelection={modelSelection}
      provider={providers.find((provider) => provider.instanceId === providerInstanceId)}
      providers={providers}
      driver={props.remote === undefined ? props.driver : undefined}
      elapsed={props.elapsed}
      status={props.status}
      result={props.result}
      progress={props.progress}
      parentThread={parent}
      childThread={child}
      parentProject={parentProject ?? undefined}
      childProject={childProject ?? undefined}
    />
  );
}

function EnvironmentHandoffRow({
  environmentId,
  ...props
}: {
  readonly environmentId: EnvironmentId;
  readonly endpoints: HandoffEndpoints;
  readonly failed: boolean;
}) {
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  return <HandoffRow {...props} environmentId={environmentId} providers={providers} />;
}

/** Marks where `/clear` or an automation started a new provider session in this thread. */
export function FreshSessionRow() {
  const gt = useGT();
  return <TimelineSystemDivider label={gt`New session`} icon={EraserIcon} />;
}

const noSwitchProviders = Atom.make(EMPTY_SERVER_PROVIDERS);

/** A same-harness model or effort change. Shows only what changed. */
export function useModelSwitchNote(
  environmentId: EnvironmentId,
  modelSwitch: OrchestrationV2ModelSwitch | undefined,
) {
  const providers = useAtomValue(
    modelSwitch ? providersIgnoringCheckedAtAtom(environmentId) : noSwitchProviders,
  );
  if (!modelSwitch) return null;
  const label = resolveModelSwitchLabel(modelSwitch, providers, (model, provider) =>
    getTriggerDisplayModelName(model, provider?.driver),
  );
  if (label === null) return null;
  return (
    <span className="min-w-0 text-end text-xs text-muted-foreground wrap-break-word">{label}</span>
  );
}

/** Ends a thread that a fork was merged into, until the next message takes the context along. */
export function PendingMergeBackRow() {
  const gt = useGT();
  return (
    <TimelineSystemDivider
      label={gt`Context merged back. Your next message will include it.`}
      icon={PullRequestGlyph.merged}
    />
  );
}

function HandoffRow(props: {
  readonly environmentId: EnvironmentId;
  readonly endpoints: HandoffEndpoints;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly failed?: boolean;
}) {
  const gt = useGT();
  const { from: fromEndpoints, to } = props.endpoints;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const derived = deriveProviderInstanceEntries(props.providers);
  const entries = settings ? applyProviderInstanceSettings(derived, settings, null) : derived;
  return (
    <TimelineSystemDivider
      label={gt`Context handoff`}
      icon={ArrowRightLeftIcon}
      centerDetail
      tone={props.failed ? "danger" : "neutral"}
      detail={
        <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5">
          {fromEndpoints.map((endpoint, index) => (
            <span
              key={`${endpoint.instanceId}:${endpoint.model ?? ""}`}
              className="inline-flex min-w-0 items-center"
            >
              <HandoffEndpoint
                entries={entries}
                instanceId={endpoint.instanceId}
                model={endpoint.model}
              />
              {index < fromEndpoints.length - 1 ? (
                <span aria-hidden="true" className="ml-0.5">
                  ,
                </span>
              ) : null}
            </span>
          ))}
          <span className="inline-flex min-w-0 items-center gap-1.5">
            {fromEndpoints.length > 0 ? (
              <ArrowRightIcon aria-hidden="true" className="size-3 shrink-0" />
            ) : null}
            <HandoffEndpoint entries={entries} instanceId={to.instanceId} model={to.model} />
          </span>
        </span>
      }
    />
  );
}

function HandoffEndpoint(props: {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly instanceId: ProviderInstanceId;
  readonly model?: string | undefined;
}) {
  const entry = props.entries.find((candidate) => candidate.instanceId === props.instanceId);
  const showBadge = entry !== undefined && shouldShowInstanceBadge(entry, props.entries);
  const model = props.model?.trim();
  const providerModel =
    model === undefined || model.length === 0
      ? undefined
      : entry?.models.find((candidate) => candidate.slug === model);
  const label =
    providerModel !== undefined
      ? getTriggerDisplayModelName(providerModel, entry?.driverKind)
      : model !== undefined && model.length > 0
        ? model
        : (entry?.displayName ?? props.instanceId);
  const labelColor = providerTextColor(
    entry?.driverKind ?? ProviderDriverKind.make(props.instanceId),
  );
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          className="inline-flex min-w-0 items-center gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ProviderInstanceIcon
            driverKind={entry?.driverKind ?? ProviderDriverKind.make(props.instanceId)}
            displayName={entry?.displayName ?? props.instanceId}
            accentColor={entry?.accentColor}
            acpRegistryAgentId={entry?.acpRegistryAgentId}
            acpRegistryIconUrl={entry?.acpRegistryIconUrl}
            showBadge={showBadge}
            badgeText={entry?.initials}
            size="compact"
            indicatorBackground="var(--background)"
          />
          <span
            className={cn("min-w-0 wrap-anywhere font-medium", labelColor.className)}
            style={labelColor.style}
          >
            {label}
          </span>
        </span>
      }
      label={
        <>
          {entry?.displayName ?? props.instanceId} · {label}
        </>
      }
    />
  );
}
