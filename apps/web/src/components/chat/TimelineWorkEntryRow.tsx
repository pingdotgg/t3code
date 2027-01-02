import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceLine,
  TraceTitle,
  TraceIcon,
  TraceDescription,
} from "../ui/trace";
import { DiffStatLabel } from "./DiffStatLabel";
import { Plan } from "./TaskSteps";
import { ShellCommandText } from "./ShellCommandBlock";
import {
  commandDisplayText,
  withVisibleControlCharacters,
  summarizeRunningCommand,
} from "@t3tools/client-runtime/work-log/command-label";
import { referenceDragProps } from "./referenceDrag";
import { TimelinePendingApprovalRow } from "./TimelinePendingApprovalRow";
import { workEntryIconName } from "@t3tools/client-runtime/work-log/entry-icon";
import { WorkLogDetails, WorkLogRow } from "./WorkLog";
import {
  getQuestionAnswerHistory,
  getQuestionTextPreview,
  userInputRequestQuestions,
} from "@t3tools/client-runtime/work-log/user-input";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ThreadReference,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { splitThreadNames } from "@t3tools/client-runtime/thread-origin";
import { useSyncLayout } from "@legendapp/list/react";
import { Link } from "@tanstack/react-router";
import { notificationChildThreadId } from "@t3tools/client-runtime/state/thread-execution";
import {
  codexReasoningHeading,
  resolveViewedImageAsset,
  resolveWorkEntryToolPresentation,
  toolGroupAction,
  workEntryViewedImageDimensions,
  workEntryViewedImagePath,
} from "@t3tools/client-runtime/work-log/presentation";
import { t3ToolResultIndicatesFailure } from "@t3tools/client-runtime/t3ToolSummary";
import {
  threadActionReference,
  threadReadTarget,
  turnItemDetailRevision,
  turnItemNeedsDetailFetch,
} from "@t3tools/client-runtime/work-log/item-detail";
import { claudeSkillInvocation, commandNotificationLabel } from "@t3tools/shared/toolActivity";
import { msg, T, useGT, useMessages, Var, select, part } from "gt-react";
import { memo, use, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  workEntryDisplayIndicatesToolFailure,
  workEntrySignalsSevereFailure,
  workLogEntryIsToolLike,
} from "../../session-logic";
import ChatMarkdown from "../ChatMarkdown";
import { ChatMarkdownAssetImage } from "./ChatMarkdownMedia";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { findRevealRef } from "./markdownFindContext";
import { workGroupImageGallery } from "./markdownImageGallery";
import { McpSignInAction } from "./McpSignInAction";
import { useMcpServerIcon } from "./McpServerIconsContext";
import { McpSignInCard } from "./McpSignInCard";
import * as DateTime from "effect/DateTime";
import {
  CircleCheckIcon,
  CircleDotIcon,
  CircleAlertIcon,
  ExternalLinkIcon,
  XIcon,
  RotateCcwIcon,
  TerminalIcon,
} from "lucide-react";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { Button, InlineButton } from "../ui/button";
import { SideThreadsOpenContext, useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useClientSettings } from "../../hooks/useSettings";
import { useAssetUrls } from "../../assets/assetUrls";
import { observeResize } from "../../lib/observeResize";
import { useThreadTitle } from "../../state/threadTitles";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { environmentPresentations } from "../../state/presentation";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useCommandSummary, useTurnItemDetail } from "../../state/queries";
import { workEntryDisplayLabel, workEntryReadOutput } from "./MessagesTimeline.logic";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import type { MessageResolver } from "~/i18n/messages";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { FetchedToolOutput, TurnItemDetailStatus, V2ItemInspector } from "./V2ItemInspector";
import { ThreadNameLink } from "./ThreadNameLink";
import { SubagentNotificationLink } from "./V2LifecycleRow";
import {
  TimelineRowCtx,
  WorkGroupViewCtx,
  type TimelineRow,
  type TimelineWorkEntry,
} from "./timelineRowContext";
import { MESSAGE_HEADING_LEVEL, TimelineRowTimestamp, LiveActivityLabel } from "./TimelineRowParts";
import {
  failedToolIconClassName,
  toolActionTint,
  ToolActionLabel,
  toolIconAcceptsTint,
  ToolActivityIconView,
} from "./TimelineToolActivityIcon";
import {
  workToneIconClassName,
  workEntryRawCommand,
  buildToolCallExpandedBody,
} from "./TimelineWorkEntryRow.logic";
import { inspectorHasDetail, inspectorRepeatsLabel } from "./V2ItemInspector.logic";

const NO_TARGET = Atom.make(null);

export function useThreadReadTarget(
  entry: TimelineWorkEntry,
  sourceEnvironmentId: EnvironmentId,
  canNavigate: boolean,
) {
  const target = threadReadTarget(entry.structuredPayload, sourceEnvironmentId);
  const ref = target?.ref ?? null;
  const remote = ref !== null && ref.environmentId !== sourceEnvironmentId;
  const connectionPhase = useAtomValue(
    canNavigate && remote
      ? environmentPresentations.presentationAtom(ref.environmentId)
      : NO_TARGET,
    (environment) => environment?.connection.phase ?? null,
  );
  const connected = connectionPhase === "connected";
  const knownTitle = useThreadTitle(canNavigate ? ref : null, sourceEnvironmentId);
  if (target === null) return null;
  const { environmentId, threadId } = target.ref;
  const title = knownTitle || target.title;
  if (!title) return null;
  return {
    environmentId,
    threadId,
    sourceEnvironmentId,
    title,
    useLinkedRoute: remote && connectionPhase === null,
    checkLinkedRoute: remote && !connected,
  };
}

const THREAD_READ_STATUSES = ["inProgress", "completed", "failed", "declined", "stopped"] as const;
type ThreadReadStatus = (typeof THREAD_READ_STATUSES)[number];

// The label arrives resolved (or still English), so its status is found by resolving each one.
function threadReadStatus(
  label: string,
  entry: TimelineWorkEntry,
  resolve: MessageResolver,
): ThreadReadStatus | null {
  const payload = entry.structuredPayload;
  if (payload?.type !== "dynamic_tool") return null;
  if (t3ToolResultIndicatesFailure(payload.output)) return "failed";
  for (const resolver of [resolve, undefined]) {
    for (const status of THREAD_READ_STATUSES) {
      const presentation = resolveWorkEntryToolPresentation(
        { ...entry, toolLifecycleStatus: status },
        undefined,
        resolver,
      );
      if (presentation?.displayName === label) return status;
    }
  }
  return null;
}

export function threadReadLabel(
  label: string,
  entry: TimelineWorkEntry,
  target: ReturnType<typeof useThreadReadTarget>,
  resolve: MessageResolver,
) {
  const status = target && threadReadStatus(label, entry, resolve);
  if (!target || !status) return null;
  return {
    ...target,
    status,
    text: resolve(
      msg`${select(
        { status },
        {
          inProgress: part`Reading thread “${{ title: target.title }}”`,
          completed: part`Read thread “${{ title: target.title }}”`,
          failed: part`Failed to read thread “${{ title: target.title }}”`,
          declined: part`Declined to read thread “${{ title: target.title }}”`,
          stopped: part`Stopped reading thread “${{ title: target.title }}”`,
          other: part`Reading thread “${{ title: target.title }}”`,
        },
      )}`,
    ),
  };
}

export function ThreadReadLabel({
  label,
  linked,
}: {
  label: NonNullable<ReturnType<typeof threadReadLabel>>;
  linked: boolean;
}) {
  const links = useLinkedEnvironments(
    linked && label.checkLinkedRoute ? label.sourceEnvironmentId : null,
    linked && label.checkLinkedRoute ? label.environmentId : undefined,
  );
  const dir = textDirection(label.title);
  const linkProps = {
    ...referenceDragProps({
      type: "thread",
      environmentId: label.environmentId,
      threadId: label.threadId,
      title: label.title,
    }),
    className:
      "min-w-0 truncate rounded-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring",
    onClick: stopRowToggle,
    onKeyDown: stopRowToggle,
    dir,
    children: label.title,
  };
  const title = !linked ? (
    <span className="min-w-0 truncate" dir={dir}>
      {label.title}
    </span>
  ) : label.useLinkedRoute || links.has(label.environmentId) ? (
    <Link
      {...linkProps}
      to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
      params={{
        viaEnvironmentId: label.sourceEnvironmentId,
        linkedEnvironmentId: label.environmentId,
        linkedThreadId: label.threadId,
      }}
    />
  ) : (
    <Link
      {...linkProps}
      to="/$environmentId/$threadId"
      params={{ environmentId: label.environmentId, threadId: label.threadId }}
    />
  );
  return (
    <span className="flex min-w-0">
      {label.status === "completed" ? (
        <T>
          <span className="shrink-0">Read thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      ) : label.status === "failed" ? (
        <T>
          <span className="shrink-0">Failed to read thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      ) : label.status === "declined" ? (
        <T>
          <span className="shrink-0">Declined to read thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      ) : label.status === "stopped" ? (
        <T>
          <span className="shrink-0">Stopped reading thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      ) : (
        <T>
          <span className="shrink-0">Reading thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      )}
    </span>
  );
}

const toolCallExpandedBodyClassName =
  "max-h-64 cursor-text overflow-auto whitespace-pre-wrap break-words font-mono text-secondary-label text-(length:--font-size-code,var(--text-2xs)) leading-relaxed select-text";

const stopRowToggle = (e: { stopPropagation: () => void }) => e.stopPropagation();

function ReasoningTraceEntry({
  entry,
  isStreaming,
}: {
  readonly entry: TimelineWorkEntry;
  readonly isStreaming: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const projected = entry.projectedItem;
  const fetches =
    projected !== undefined &&
    projected.item.type === "reasoning" &&
    turnItemNeedsDetailFetch(projected.item);
  const detail = useTurnItemDetail(
    fetches && projected !== undefined
      ? {
          environmentId: ctx.activeThreadEnvironmentId,
          threadId: projected.sourceThreadId,
          itemId: projected.sourceItemId,
          revision: turnItemDetailRevision(projected.item),
        }
      : null,
    ctx.turnItemSource?.detail,
  );
  const fetchedItem = detail.data?.item;
  const fetchedReasoning = fetchedItem?.type === "reasoning" ? fetchedItem : null;
  const text = fetchedReasoning !== null ? fetchedReasoning.text : (entry.detail ?? "");
  const pending = fetches && fetchedReasoning === null && detail.isPending;
  const unavailable = fetches && fetchedReasoning === null && detail.data?.item === null;
  const error = fetches && fetchedReasoning === null && !unavailable ? detail.error : null;
  return (
    <>
      {text ? (
        <ChatMarkdown
          className="text-muted-foreground"
          text={text}
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          skills={ctx.skills}
          isStreaming={isStreaming}
          streamingId={entry.id}
          headingLevelOffset={MESSAGE_HEADING_LEVEL}
          onUseArtifactTemplate={ctx.onUseArtifactTemplate}
          onImageExpand={ctx.onImageExpand}
          lineBreaks
        />
      ) : null}
      {pending || error || unavailable ? (
        <TurnItemDetailStatus pending={pending} error={error} unavailable={unavailable} />
      ) : null}
    </>
  );
}

type WorkEntryRowProps = {
  workEntry: TimelineWorkEntry;
  workspaceRoot: string | undefined;
  displayLabel?: string | undefined;
  groupAnchorKey?: string;
  running?: boolean;
  live?: boolean;
};

/** The threads a row names: what a notice is about, who answered, or what a tool call acted on. */
function rowRelatedThreads(
  item: OrchestrationV2TurnItem | undefined,
  environmentId: EnvironmentId,
): ReadonlyArray<OrchestrationV2ThreadReference> {
  if (item?.type === "notification") return item.threads ?? [];
  const reference =
    item?.type === "user_input_request"
      ? item.answeredBy
      : threadActionReference(item, environmentId);
  return reference ? [reference] : [];
}

function useEntryDisclosure(
  { workEntry, groupAnchorKey, live }: WorkEntryRowProps,
  autoExpand?: boolean,
) {
  const ctx = use(TimelineRowCtx);
  const group = use(WorkGroupViewCtx);
  const { entryDisclosures } = group?.state ?? ctx.workGroupViewState;
  const [open, setOpen] = useState<boolean | undefined>(() => entryDisclosures.get(workEntry.id));
  const syncLayout = useSyncLayout();
  const setExpanded = (next: boolean) => {
    if (group) group.onToggleEntry();
    else if (groupAnchorKey !== undefined) ctx.onToggleWorkEntry(groupAnchorKey);
    entryDisclosures.set(workEntry.id, next);
    setOpen(next);
    syncLayout();
  };
  return { expanded: open ?? autoExpand ?? live === true, setExpanded };
}

function ReasoningRow(props: WorkEntryRowProps) {
  const gt = useGT();
  const { workEntry: entry } = props;
  const { expanded, setExpanded } = useEntryDisclosure(props);
  const item = entry.projectedItem?.item ?? entry.structuredPayload;
  const heading = codexReasoningHeading(item, entry.detail);
  if (heading) {
    return (
      <TraceLine data-work-entry-id={entry.id} data-v2-item-type="reasoning">
        <TraceTitle wrap>
          <LiveActivityLabel active={props.running === true} wrap>
            {heading}
          </LiveActivityLabel>
        </TraceTitle>
      </TraceLine>
    );
  }
  const line = (
    <TraceLine status={props.live ? "running" : undefined}>
      <TraceIcon>{props.live ? <CircleDotIcon /> : <CircleCheckIcon />}</TraceIcon>
      <TraceTitle>
        <LiveActivityLabel active={props.running === true}>
          {props.live ? gt`Thinking…` : gt`Thought`}
        </LiveActivityLabel>
      </TraceTitle>
    </TraceLine>
  );
  if (!entry.detail?.trim() && !(item?.type === "reasoning" && item.textOmitted)) return line;
  return (
    <TraceCollapsible
      open={expanded}
      onOpenChange={setExpanded}
      data-v2-item-type="reasoning"
      data-v2-item-visibility={entry.projectedItem?.visibility}
    >
      <TraceCollapsibleTrigger data-work-entry-id={entry.id}>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <WorkLogDetails followLive={props.live === true}>
          <ReasoningTraceEntry entry={entry} isStreaming={props.live === true} />
        </WorkLogDetails>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function TerminalRow(
  props: WorkEntryRowProps & {
    command: Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const ctx = use(TimelineRowCtx);
  const { workEntry, command } = props;
  const exit = command.exitCode;
  const failed =
    workEntryDisplayIndicatesToolFailure(workEntry) || (exit !== undefined && exit !== 0);
  const summariesEnabled = useClientSettings((settings) => settings.summarizeRunningCommands);
  const { expanded, setExpanded } = useEntryDisclosure(props, false);
  // A provider can stop a turn before it sends its final tool event.
  const summarize =
    summariesEnabled &&
    !expanded &&
    !failed &&
    (workEntry.toolLifecycleStatus === "completed" || props.running === true);
  const projectedItem = workEntry.projectedItem;
  const modelSummary = useCommandSummary(
    summarize && ctx.turnItemSource === undefined && projectedItem !== undefined
      ? {
          command: command.input,
          description: command.description,
          environmentId: ctx.activeThreadEnvironmentId,
          threadId: projectedItem.sourceThreadId,
          itemId: projectedItem.sourceItemId,
        }
      : null,
  );
  const summary = summarize
    ? summarizeRunningCommand(
        command.input,
        m,
        modelSummary ?? command.description,
        command.status === "completed",
      )
    : null;
  const code = expanded
    ? withVisibleControlCharacters(command.input)
    : (summary ?? commandDisplayText(command.input));
  return (
    <TraceCollapsible
      open={expanded}
      onOpenChange={setExpanded}
      data-v2-item-type="command_execution"
      data-v2-item-visibility={workEntry.projectedItem?.visibility}
    >
      <div
        className={cn(
          "group/timeline-row flex min-h-6 min-w-0 items-center gap-2 rounded-md px-1 hover:bg-foreground/[0.045] motion-safe:transition-colors",
          expanded && "bg-foreground/[0.035]",
        )}
      >
        <TraceCollapsibleTrigger
          data-work-entry-id={workEntry.id}
          aria-busy={props.live || undefined}
          aria-label={failed ? gt`${{ label: code }}, tool call failed` : (summary ?? code)}
          onClick={(event) => {
            const selection = event.currentTarget.ownerDocument.getSelection();
            if (
              selection &&
              !selection.isCollapsed &&
              event.currentTarget.contains(selection.anchorNode)
            ) {
              event.preventBaseUIHandler();
            }
          }}
        >
          <TraceLine status={failed ? "error" : props.running ? "running" : undefined}>
            <TraceIcon>
              <TerminalIcon />
            </TraceIcon>
            <TraceTitle wrap={expanded}>
              <LiveActivityLabel
                active={props.running === true && !failed}
                wrap={expanded}
                overlay={
                  summary ?? (
                    <bdi dir="ltr" className="font-mono whitespace-nowrap">
                      {code}
                    </bdi>
                  )
                }
              >
                {summary ? (
                  <span className="select-text">
                    <ToolActionLabel label={summary} />
                  </span>
                ) : (
                  <bdi
                    dir="ltr"
                    className={
                      expanded
                        ? "font-mono whitespace-pre-wrap select-text"
                        : "font-mono whitespace-nowrap select-text"
                    }
                  >
                    {expanded ? <ShellCommandText code={code} /> : code}
                  </bdi>
                )}
              </LiveActivityLabel>
            </TraceTitle>
            {exit !== undefined && exit !== 0 ? (
              <TraceDescription>
                <T>
                  exit <Var>{exit}</Var>
                </T>
              </TraceDescription>
            ) : null}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TimelineRowTimestamp
          createdAt={workEntry.createdAt}
          timestampFormat={ctx.timestampFormat}
          className="ms-auto"
        />
      </div>
      <TraceCollapsibleContent compact>
        {workEntry.projectedItem ? (
          <V2ItemInspector
            projectedItem={workEntry.projectedItem}
            environmentId={ctx.activeThreadEnvironmentId}
            cwd={ctx.markdownCwd}
            workspaceRoot={props.workspaceRoot}
            onOpenToolDiff={ctx.onOpenToolDiff}
            onImageExpand={ctx.onImageExpand}
            source={ctx.turnItemSource}
            rowLabel={code}
            commandInTitle
          />
        ) : null}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

export const SimpleWorkEntryRow = memo(function SimpleWorkEntryRow(props: WorkEntryRowProps) {
  const item = props.workEntry.projectedItem?.item;
  if (props.workEntry.itemType === "reasoning") return <ReasoningRow {...props} />;
  if (
    item?.type === "command_execution" &&
    item.input.trim() &&
    toolGroupAction(props.workEntry) !== "read"
  ) {
    return <TerminalRow {...props} command={item} />;
  }
  if (item?.type === "todo_list") {
    return <Plan item={item} visibility={props.workEntry.projectedItem?.visibility} />;
  }
  const childThreadId =
    item?.type === "notification" ? notificationChildThreadId(item.source) : undefined;
  if (item?.type !== "notification" || childThreadId === undefined) {
    return <WorkEntryLogRow {...props} />;
  }
  const ctx = use(TimelineRowCtx);
  return (
    <SubagentNotificationLink
      parentRef={scopeThreadRef(ctx.activeThreadEnvironmentId, item.threadId)}
      childThreadId={childThreadId}
      taskIds={item.source.kind === "delegated_task" ? item.source.taskIds : undefined}
      outcome={item.outcome}
      createdAt={props.workEntry.createdAt}
      timestampFormat={ctx.timestampFormat}
      onOpenThread={ctx.onOpenThread}
      fallback={<WorkEntryLogRow {...props} />}
    />
  );
});

export function ViewedImagesTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "viewed-images" }>;
}) {
  const { threadRef, workspaceRoot, onImageExpand } = use(TimelineRowCtx);
  if (!threadRef) return null;
  return (
    <div className="flex flex-wrap items-start gap-2 px-0.5" data-image-gallery>
      {row.images.map(({ path, pending, dimensions }) => {
        const image = resolveViewedImageAsset(path, {
          threadId: threadRef.threadId,
          workspaceRoot,
        });
        return image ? (
          <ChatMarkdownAssetImage
            key={path}
            environmentId={threadRef.environmentId}
            resource={image.resource}
            pending={pending}
            alt={image.alt}
            srcFragment={image.srcFragment}
            knownSize={dimensions}
            workspaceRoot={workspaceRoot}
            maxHeightRem={10}
            onImageExpand={onImageExpand}
          />
        ) : null;
      })}
    </div>
  );
}

function WorkEntryLogRow(props: WorkEntryRowProps) {
  const { workEntry, workspaceRoot, displayLabel } = props;
  const ctx = use(TimelineRowCtx);
  const serverIcon = useMcpServerIcon(workEntry.toolSource?.key);
  const gt = useGT();
  const m = useMessages();
  const { threadRef, onImageExpand, timestampFormat } = ctx;
  const { retryableWorkspacePreparationRunIds, onRetryWorkspacePreparation } = ctx;
  const threadTarget = useThreadReadTarget(
    workEntry,
    ctx.activeThreadEnvironmentId,
    ctx.threadRef !== null,
  );
  const createdThread =
    workEntry.projectedItem?.item.type === "thread_created"
      ? workEntry.projectedItem.item
      : undefined;
  const notifiedSubagentThreadId =
    workEntry.projectedItem?.item.type === "notification"
      ? notificationChildThreadId(workEntry.projectedItem.item.source)
      : undefined;
  const canOpenThreads = use(SideThreadsOpenContext);
  const relatedThreads = canOpenThreads
    ? rowRelatedThreads(workEntry.projectedItem?.item, ctx.activeThreadEnvironmentId)
    : [];
  const groupView = use(WorkGroupViewCtx);
  const { expanded, setExpanded } = useEntryDisclosure(props);
  const labelRef = useRef<HTMLSpanElement>(null);
  const [labelCutOff, setLabelCutOff] = useState(false);
  const toggleExpanded = () => {
    if (expanded && workEntry.projectedItem?.item.type === "file_change") setLabelCutOff(false);
    setExpanded(!expanded);
  };
  const questionHeading = workEntry.questionAnswer
    ? getQuestionTextPreview(workEntry.questionAnswer)
    : "";
  const item = workEntry.projectedItem?.item;
  const previewText =
    questionHeading || (displayLabel ?? workEntryDisplayLabel(workEntry, workspaceRoot, m));
  const labelOnly = item !== undefined && inspectorRepeatsLabel(item, previewText);
  // An opened edit row wraps a cut-off file name, since its panel no longer repeats the path.
  const opensFileName = expanded && item?.type === "file_change";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only layout knows whether the label fits on one line
  useLayoutEffect(() => {
    const container = labelRef.current;
    const label = props.running
      ? (container?.querySelector("[data-activity-label]") ?? container)
      : container;
    const measures = labelOnly ? !expanded : opensFileName && !labelCutOff;
    if (!label || !measures || !previewText) return;
    const measure = () => setLabelCutOff(label.scrollWidth > label.clientWidth);
    measure();
    return observeResize(label, measure);
  }, [labelOnly, expanded, opensFileName, labelCutOff, previewText, props.running]);
  const labelUncut = expanded && (labelOnly || (opensFileName && labelCutOff));
  // Only a notice's summary names its threads; a question can repeat a thread's title by chance.
  const threadNames =
    item?.type === "notification"
      ? splitThreadNames(previewText, relatedThreads)
      : { parts: [previewText], unnamed: relatedThreads };
  // Every name in the label is a link, so none may be cut off.
  const wrapLabel = labelUncut || threadNames.parts.length > 1;
  const selectableLabel = labelUncut || opensFileName;
  const commandNotice =
    !wrapLabel && item?.type === "notification" && item.summary === previewText
      ? commandNotificationLabel(item)
      : undefined;
  const pendingApproval =
    item?.type === "approval_request" ? ctx.pendingApprovals.get(item.requestId) : undefined;
  if (pendingApproval) return <TimelinePendingApprovalRow approval={pendingApproval} />;
  const notice = workEntry.structuredPayload;
  // The sign-in that finishes a server an agent added for the user; other notices stay rows.
  if (
    notice?.type === "system_notice" &&
    notice.mcpSignIn?.requested === true &&
    notice.providerThreadId !== null
  ) {
    return (
      <McpSignInCard
        environmentId={ctx.activeThreadEnvironmentId}
        threadId={notice.threadId}
        providerThreadId={notice.providerThreadId}
        server={notice.mcpSignIn.server}
        noticeAt={DateTime.toEpochMillis(notice.updatedAt)}
      />
    );
  }
  if (item?.type === "error" && item.status === "failed") {
    const warning = item.failure.class === "usage_limit";
    const resetAt = item.failure.resetAt;
    const verificationUrl = item.failure.verificationUrl;
    // The reset time is the viewer's local time; naming the zone keeps it
    // unambiguous. Both read the zone now, since the device's can change.
    const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    const resetTime = resetAt
      ? `${formatUpcomingTimestamp(resetAt, timestampFormat, undefined, timeZone, m)} (${timeZone})`
      : null;
    const label = warning
      ? resetTime
        ? gt`Usage limit reached. Retry after ${{ resetTime }}.`
        : gt`Usage limit reached.`
      : workEntry.label;
    const retryRunId =
      item.runId !== null &&
      retryableWorkspacePreparationRunIds.has(item.runId) &&
      item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE
        ? item.runId
        : null;
    return (
      <WorkLogRow
        data-v2-item-type="error"
        data-v2-item-visibility={workEntry.projectedItem?.visibility}
        wrapLabel
        icon={
          <CircleAlertIcon
            className={cn("size-4", warning ? "text-warning" : "text-destructive")}
          />
        }
        label={
          <span
            className={cn(
              "text-sm font-medium",
              warning ? "text-warning-foreground" : "text-destructive-foreground",
            )}
          >
            {label}
          </span>
        }
        trailing={
          <TimelineRowTimestamp
            createdAt={workEntry.createdAt}
            timestampFormat={timestampFormat}
            alwaysVisible
          />
        }
      >
        {!warning ? (
          <p className="ms-7.5 whitespace-pre-wrap break-words py-1 text-sm leading-relaxed text-foreground/80">
            {item.failure.message}
          </p>
        ) : null}
        {verificationUrl !== undefined ? (
          <div className="ms-7.5 pb-1">
            <Button
              size="xs"
              variant="outline"
              render={<a href={verificationUrl} target="_blank" rel="noopener noreferrer" />}
            >
              <T>Verify Google account</T>
              <ExternalLinkIcon aria-hidden />
            </Button>
          </div>
        ) : null}
        {retryRunId !== null && onRetryWorkspacePreparation ? (
          <div className="ms-7.5 pb-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onRetryWorkspacePreparation(retryRunId)}
            >
              <RotateCcwIcon aria-hidden />
              <T>Retry</T>
            </Button>
          </div>
        ) : null}
      </WorkLogRow>
    );
  }
  const toneIconClassName = workToneIconClassName(workEntry.tone);
  const showWarningIndicator = workEntry.sourceActivityKind === "runtime.warning";
  const showFailedIndicator =
    !showWarningIndicator && workEntryDisplayIndicatesToolFailure(workEntry);
  const showDestructiveRowStyle =
    !showWarningIndicator &&
    showFailedIndicator &&
    (workEntrySignalsSevereFailure(workEntry) || !workLogEntryIsToolLike(workEntry));
  const entryIconName =
    showWarningIndicator || showDestructiveRowStyle ? "circle-alert" : workEntryIconName(workEntry);
  const entryToolIcon =
    showWarningIndicator || showDestructiveRowStyle
      ? undefined
      : (workEntry.toolIcon ?? workEntry.toolSource?.icon ?? serverIcon);
  const answerPreview = workEntry.questionAnswer
    ? getQuestionAnswerHistory(
        workEntry.questionAnswer,
        userInputRequestQuestions(workEntry.structuredPayload),
        m,
      ).preview
    : null;
  const viewedImagePath = workEntryViewedImagePath(workEntry);
  const payload = workEntry.structuredPayload;
  const mcpSignIn =
    payload?.type === "system_notice" &&
    payload.mcpSignIn !== undefined &&
    payload.providerThreadId !== null ? (
      <McpSignInAction
        environmentId={ctx.activeThreadEnvironmentId}
        threadId={payload.threadId}
        providerThreadId={payload.providerThreadId}
        server={payload.mcpSignIn.server}
        noticeAt={DateTime.toEpochMillis(payload.updatedAt)}
      />
    ) : null;
  const skill =
    payload?.type === "dynamic_tool"
      ? claudeSkillInvocation(payload.toolName, payload.input)
      : undefined;
  const fileRead = toolGroupAction(workEntry) === "read";
  const plainOutput = fileRead
    ? workEntryReadOutput(workEntry, workspaceRoot)
    : skill
      ? (skill.args ?? null)
      : undefined;
  const viewedImage =
    viewedImagePath && threadRef
      ? resolveViewedImageAsset(viewedImagePath, {
          threadId: threadRef.threadId,
          workspaceRoot,
        })
      : null;
  const groupViewedImages = groupView?.viewedImages;
  // Images in this entry's expanded body page through the group's viewed images, like its strip.
  const expandImage =
    viewedImage && groupViewedImages
      ? (preview: ExpandedImagePreview) =>
          onImageExpand(workGroupImageGallery(groupViewedImages, viewedImagePath, preview))
      : onImageExpand;
  const canExpand =
    previewText.trim().length > 0 ||
    (workEntry.itemType === "dynamic_tool" && workEntry.toolData !== undefined) ||
    Boolean(
      workEntryRawCommand(workEntry) ||
      workEntry.command?.trim() ||
      workEntry.detail?.trim() ||
      workEntry.changedFiles?.length ||
      viewedImage,
    );
  const expandedBody =
    expanded && (plainOutput !== undefined || item === undefined)
      ? plainOutput !== undefined
        ? plainOutput
        : buildToolCallExpandedBody(
            workEntry,
            workspaceRoot,
            previewText,
            viewedImage ? viewedImagePath : null,
            m,
          )
      : null;
  const plainBody = expandedBody ? (
    <pre aria-keyshortcuts="Space Shift+Space" className={toolCallExpandedBodyClassName}>
      {expandedBody}
    </pre>
  ) : null;
  const showsPlainToolOutput =
    plainOutput !== undefined &&
    item !== undefined &&
    (turnItemNeedsDetailFetch(item) ||
      (fileRead && item.type === "dynamic_tool" && item.output != null));
  const canExpandProjectedItem = labelOnly
    ? expanded || labelCutOff
    : plainOutput !== undefined
      ? Boolean(plainOutput || viewedImage || workEntry.questionAnswer || showsPlainToolOutput)
      : item === undefined
        ? canExpand
        : Boolean(viewedImage || workEntry.questionAnswer || inspectorHasDetail(item));
  const iconWrapperClass = cn(
    "flex size-4 items-center justify-center",
    showWarningIndicator
      ? "text-warning"
      : showDestructiveRowStyle
        ? "text-destructive"
        : showFailedIndicator
          ? failedToolIconClassName
          : workEntry.tone === "tool"
            ? toolActionTint(entryIconName)
            : toneIconClassName,
  );
  const headingClass = showWarningIndicator
    ? "font-medium text-warning-foreground"
    : showDestructiveRowStyle
      ? "font-medium text-destructive-foreground"
      : expanded
        ? "text-foreground"
        : workLogEntryIsToolLike(workEntry)
          ? "text-secondary-label"
          : "text-foreground/80";
  const threadLabel = threadReadLabel(previewText, workEntry, threadTarget, m);
  const accessiblePreview = [threadLabel?.text ?? previewText, answerPreview]
    .filter(Boolean)
    .join(": ");
  const accessibleDisplayText = showFailedIndicator
    ? gt`${{ label: accessiblePreview }}, tool call failed`
    : accessiblePreview;
  const threadLink = (reference: OrchestrationV2ThreadReference) => (
    <ThreadNameLink
      key={`${reference.environmentId ?? ""}:${reference.threadId}`}
      environmentId={ctx.activeThreadEnvironmentId}
      reference={reference}
      onOpenThread={ctx.onOpenThread}
    />
  );
  const rowToggleProps = canExpandProjectedItem
    ? {
        role: "button" as const,
        tabIndex: 0 as const,
        "aria-label": accessibleDisplayText,
        "aria-expanded": expanded,
        onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            toggleExpanded();
          }
        },
      }
    : undefined;

  return (
    <WorkLogRow
      data-work-entry-id={workEntry.id}
      data-v2-item-type={workEntry.projectedItem?.item.type}
      data-v2-item-visibility={workEntry.projectedItem?.visibility}
      onClick={
        canExpandProjectedItem
          ? (event) => {
              const selection = selectableLabel
                ? event.currentTarget.ownerDocument.defaultView?.getSelection()
                : null;
              if (
                selection &&
                !selection.isCollapsed &&
                labelRef.current?.contains(selection.anchorNode) &&
                selection.containsNode(event.target as Node, true)
              ) {
                event.stopPropagation();
                return;
              }
              toggleExpanded();
            }
          : undefined
      }
      toggle={rowToggleProps}
      wrapLabel={wrapLabel}
      icon={
        <span
          className={iconWrapperClass}
          role={showFailedIndicator ? "img" : undefined}
          aria-label={showFailedIndicator ? gt`Tool call failed` : undefined}
        >
          <ToolActivityIconView
            icon={entryToolIcon}
            fallbackName={entryIconName}
            className="block size-4 shrink-0 stroke-2"
            muted={!showFailedIndicator}
          />
        </span>
      }
      label={
        <div className="min-w-0 flex-1 overflow-hidden">
          <p className="flex min-w-0 w-full items-baseline gap-1.5 text-sm leading-relaxed">
            <span
              ref={commandNotice ? undefined : labelRef}
              className={cn(
                answerPreview || mcpSignIn ? "min-w-0" : "min-w-0 flex-1",
                wrapLabel
                  ? "whitespace-pre-wrap wrap-anywhere"
                  : commandNotice
                    ? "flex"
                    : "truncate",
                selectableLabel && "select-text!",
                headingClass,
              )}
            >
              {commandNotice ? (
                <>
                  <span ref={labelRef} className="truncate">
                    {commandNotice.label}
                  </span>
                  <span className="shrink-0">{commandNotice.suffix}</span>
                </>
              ) : threadLabel ? (
                <ThreadReadLabel label={threadLabel} linked={ctx.threadRef !== null} />
              ) : item?.type === "notification" ? (
                threadNames.parts.map((part) =>
                  typeof part === "string" ? part : threadLink(part),
                )
              ) : (
                <LiveActivityLabel
                  active={
                    props.running === true &&
                    !showFailedIndicator &&
                    !showWarningIndicator &&
                    !showDestructiveRowStyle
                  }
                  wrap={wrapLabel}
                >
                  {item?.type === "file_change" ? (
                    <bdi className="font-medium text-foreground/90">{previewText}</bdi>
                  ) : workEntry.itemType === "dynamic_tool" ||
                    workEntry.itemType === "web_search" ? (
                    <ToolActionLabel label={previewText} />
                  ) : (
                    previewText
                  )}
                </LiveActivityLabel>
              )}
            </span>
            {answerPreview ? (
              <span
                dir="auto"
                className={cn(
                  "min-w-0 truncate",
                  expanded ? "text-muted-foreground" : "text-foreground",
                )}
              >
                {answerPreview}
              </span>
            ) : null}
            {mcpSignIn}
          </p>
        </div>
      }
      beside={
        threadNames.unnamed.length === 0
          ? undefined
          : threadNames.unnamed.map((reference) => (
              <span
                key={`${reference.environmentId ?? ""}:${reference.threadId}`}
                className="flex max-w-full min-w-0"
              >
                {item?.type === "user_input_request" ? (
                  <span className="flex min-w-0 gap-1 text-muted-foreground">
                    <T context="the thread's name follows">
                      <span className="shrink-0">answered by</span>{" "}
                      <Var>{threadLink(reference)}</Var>
                    </T>
                  </span>
                ) : (
                  threadLink(reference)
                )}
              </span>
            ))
      }
      trailing={
        <>
          {!expanded &&
          item?.type === "file_change" &&
          (item.additions !== undefined || item.deletions !== undefined) ? (
            <DiffStatLabel
              additions={item.additions ?? 0}
              deletions={item.deletions ?? 0}
              layout="inline"
              className="shrink-0 text-xs"
            />
          ) : null}
          {item?.type === "command_execution" &&
          item.exitCode !== undefined &&
          item.exitCode !== 0 ? (
            <span className="shrink-0 font-mono text-xs text-destructive-foreground">
              <T>
                exit <Var>{item.exitCode}</Var>
              </T>
            </span>
          ) : null}
          {/* Notices skip the timestamp so hovering never moves Sign in. */}
          {item?.type !== "system_notice" ? (
            <TimelineRowTimestamp
              createdAt={workEntry.createdAt}
              timestampFormat={timestampFormat}
              className="leading-6"
            />
          ) : null}
          {createdThread && canOpenThreads ? (
            <button
              type="button"
              className="shrink-0 rounded-sm text-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              {...referenceDragProps({
                type: "thread",
                environmentId: ctx.activeThreadEnvironmentId,
                threadId: createdThread.targetThreadId,
                title: createdThread.title ?? gt`Thread`,
              })}
              aria-label={
                createdThread.title != null
                  ? gt`Open ${{ title: createdThread.title }}`
                  : gt`Open created thread`
              }
              onClick={(event) => {
                event.stopPropagation();
                ctx.onOpenThread(createdThread.targetThreadId);
              }}
              onKeyDown={stopRowToggle}
            >
              <T>Open chat</T>
            </button>
          ) : null}
          {notifiedSubagentThreadId && canOpenThreads ? (
            <NotifiedSubagentOpenButton
              threadId={notifiedSubagentThreadId}
              onOpenThread={ctx.onOpenThread}
              onKeyDown={stopRowToggle}
            />
          ) : null}
          {showFailedIndicator &&
          !showDestructiveRowStyle &&
          !toolIconAcceptsTint(entryToolIcon) ? (
            <XIcon aria-hidden className={cn("size-3 shrink-0", failedToolIconClassName)} />
          ) : null}
        </>
      }
    >
      {expanded && viewedImage && threadRef ? (
        <WorkLogDetails kind="media">
          <ChatMarkdownAssetImage
            environmentId={threadRef.environmentId}
            resource={viewedImage.resource}
            alt={viewedImage.alt}
            srcFragment={viewedImage.srcFragment}
            knownSize={workEntryViewedImageDimensions(workEntry)}
            workspaceRoot={workspaceRoot}
            maxHeightRem={16}
            onImageExpand={expandImage}
          />
        </WorkLogDetails>
      ) : null}
      {(expanded || ctx.findActive) && workEntry.questionAnswer ? (
        <QuestionAnswerHistory
          answer={workEntry.questionAnswer}
          questions={userInputRequestQuestions(workEntry.structuredPayload)}
          hidden={!expanded}
          revealRef={findRevealRef(() => {
            if (!expanded) toggleExpanded();
          })}
        />
      ) : null}
      {expanded &&
      !labelOnly &&
      !workEntry.questionAnswer &&
      canExpandProjectedItem &&
      (expandedBody ||
        showsPlainToolOutput ||
        (workEntry.projectedItem && plainOutput === undefined)) ? (
        <WorkLogDetails kind={item?.type === "file_change" ? "compact-panel" : "panel"}>
          {workEntry.projectedItem && plainOutput === undefined ? (
            <V2ItemInspector
              projectedItem={workEntry.projectedItem}
              environmentId={ctx.activeThreadEnvironmentId}
              cwd={ctx.markdownCwd}
              workspaceRoot={workspaceRoot}
              onOpenToolDiff={ctx.onOpenToolDiff}
              onImageExpand={expandImage}
              source={ctx.turnItemSource}
              rowLabel={previewText}
            />
          ) : showsPlainToolOutput && workEntry.projectedItem ? (
            <FetchedToolOutput
              projectedItem={workEntry.projectedItem}
              environmentId={ctx.activeThreadEnvironmentId}
              fileRead={fileRead}
              cwd={ctx.markdownCwd ?? workspaceRoot}
              workspaceRoot={workspaceRoot}
              fallbackBody={plainBody}
              onImageExpand={expandImage}
              source={ctx.turnItemSource}
              showsViewedImage={Boolean(viewedImage)}
            />
          ) : (
            plainBody
          )}
        </WorkLogDetails>
      ) : null}
    </WorkLogRow>
  );
}

function QuestionAnswerHistory({
  answer,
  questions,
  hidden,
  revealRef,
}: {
  answer: import("@t3tools/contracts/providerPolicy").UserInputAttachmentAnswerPayload;
  questions: ReturnType<typeof userInputRequestQuestions>;
  hidden: boolean;
  revealRef: ReturnType<typeof findRevealRef>;
}) {
  const { activeThreadEnvironmentId } = use(TimelineRowCtx);
  const { entries } = getQuestionAnswerHistory(answer, questions, useMessages());
  const attachments = Object.values(answer.attachmentsByQuestionId).flat();
  const resources = attachments.map((attachment) => ({
    _tag: "attachment" as const,
    attachmentId: attachment.id,
  }));
  const urls = useAssetUrls(activeThreadEnvironmentId, resources);
  return (
    // Mounted while find is open so a collapsed card's matches exist; `beforematch` does not bubble.
    <div
      ref={revealRef}
      hidden={hidden}
      className="ms-7.5 mt-2 space-y-2"
      onClick={stopRowToggle}
      data-thread-find-text="true"
    >
      {entries.map((entry) => {
        return (
          <div key={entry.id} className="space-y-1">
            {answer.questionTextById?.[entry.id] ? (
              <p className="whitespace-pre-wrap text-sm text-muted-foreground">
                {answer.questionTextById[entry.id]}
              </p>
            ) : null}
            {entry.text ? (
              <p className="ms-3 whitespace-pre-wrap text-sm text-muted-foreground">{entry.text}</p>
            ) : null}
            <div className="flex flex-wrap gap-2" data-thread-find-ignore>
              {entry.attachments.map((attachment) => {
                const url = urls[attachments.indexOf(attachment)];
                return (
                  <a
                    key={attachment.id}
                    href={url ?? undefined}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sm underline"
                  >
                    {attachment.type === "image" && url ? (
                      <img
                        src={url}
                        alt={attachment.name}
                        className="h-20 max-w-32 rounded object-contain"
                      />
                    ) : (
                      attachment.name
                    )}
                  </a>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function NotifiedSubagentOpenButton(props: {
  readonly threadId: ThreadId;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
  readonly onKeyDown: (event: KeyboardEvent) => void;
}) {
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const { activeThreadEnvironmentId: environmentId } = use(TimelineRowCtx);
  const ref = scopeThreadRef(environmentId, props.threadId);
  const title = useThreadTitle(ref, environmentId) ?? gt`Subagent`;
  const handlers = trigger((intent) => props.onOpenThread(props.threadId, undefined, intent), {
    reference: { ...ref, title },
  });
  return (
    <InlineButton
      aria-label={gt`Open subagent thread`}
      {...handlers}
      onClick={(event) => {
        event.stopPropagation();
        handlers.onClick?.(event);
      }}
      onKeyDown={(event) => {
        props.onKeyDown(event);
        handlers.onKeyDown?.(event);
      }}
    >
      <T>Open subagent</T>
    </InlineButton>
  );
}
