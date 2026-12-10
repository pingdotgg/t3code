import { sliceThoughtPreviewSource, thoughtPreviewMarkdown } from "./TimelineWorkEntryRow.logic";
import {
  TimelineAnsweredApprovalRow,
  TimelinePendingApprovalRow,
} from "./TimelinePendingApprovalRow";
import { MESSAGE_HEADING_LEVEL } from "./TimelineRowParts";
import {
  TimelineApprovalCtx,
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineRow,
  type TimelineWorkEntry,
  WorkGroupViewCtx,
} from "./timelineRowContext";
import {
  ToolActivityIconView,
  failedToolIconClassName,
  toolIconAcceptsTint,
} from "./TimelineToolActivityIcon";
import {
  buildToolCallExpandedBody,
  workEntryIconName,
  workToneIcon,
} from "./TimelineWorkEntryRow.logic";
import { WORK_LOG_OUTPUT_CLASS_NAME, WorkLogDetails, WorkLogRow } from "./WorkLog";
import {
  getQuestionAnswerPreview,
  getQuestionAnswerText,
  getQuestionTextPreview,
  hasQuestionAnswer,
  userInputRequestQuestions,
} from "@t3tools/client-runtime/work-log/user-input";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useSyncLayout } from "@legendapp/list/react";
import { Link } from "@tanstack/react-router";
import { notificationChildThreadId } from "@t3tools/client-runtime/state/thread-execution";
import {
  resolveViewedImageAsset,
  resolveWorkEntryToolPresentation,
  toolGroupAction,
  type ViewedImage,
  workEntriesViewedImages,
  workEntryViewedImagePath,
} from "@t3tools/client-runtime/work-log/presentation";
import { t3ToolResultIndicatesFailure } from "@t3tools/client-runtime/t3ToolSummary";
import {
  threadReadTarget,
  turnItemDetailRevision,
  turnItemNeedsDetailFetch,
} from "@t3tools/client-runtime/work-log/item-detail";
import { claudeSkillInvocation } from "@t3tools/shared/toolActivity";
import { msg, T, useGT, useMessages, Var, select, part, plural } from "gt-react";
import { memo, use, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  workEntryDisplayIndicatesToolFailure,
  workEntrySignalsSevereFailure,
  workLogEntryIsToolLike,
} from "../../session-logic";
import ChatMarkdown from "../ChatMarkdown";
import { ChatMarkdownAssetImage } from "./ChatMarkdownMedia";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { workGroupImageGallery } from "./markdownImageGallery";
import { McpSignInAction } from "./McpSignInAction";
import { useMcpServerIcon } from "./McpServerIconsContext";
import { McpSignInCard } from "./McpSignInCard";
import { ReadableErrorBody } from "./ReadableErrorBody";
import * as DateTime from "effect/DateTime";
import { CircleAlertIcon, ExternalLinkIcon, XIcon, RotateCcwIcon } from "lucide-react";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { Button, InlineButton } from "../ui/button";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useAssetUrls } from "../../assets/assetUrls";
import { observeResize } from "../../lib/observeResize";
import { useThreadShell } from "../../state/entities";
import { RunningFor } from "./RunningFor";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { environmentPresentations } from "../../state/presentation";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentQuerySelector } from "../../state/query";
import { useTurnItemDetail } from "../../state/queries";
import { workEntryDisplayLabel, workEntryReadOutput } from "./MessagesTimeline.logic";
import { cn } from "~/lib/utils";
import type { MessageResolver } from "~/i18n/messages";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import {
  FetchedToolOutput,
  TurnItemDetailStatus,
  V2ItemInspector,
  v2ItemInspectorHasContent,
} from "./V2ItemInspector";
import { SubagentNotificationLink } from "./V2LifecycleRow";
import { inspectorRepeatsLabel } from "./V2ItemInspector.logic";

const NO_TARGET_ENVIRONMENT = Atom.make(null);
const readThreadTitles = (result: AsyncResult.AsyncResult<Record<ThreadId, string>, unknown>) =>
  AsyncResult.getOrElse(result, () => null);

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
      : NO_TARGET_ENVIRONMENT,
    (environment) => environment?.connection.phase ?? null,
  );
  const connected = connectionPhase === "connected";
  const shell = useThreadShell(canNavigate ? ref : null);
  const titles = useEnvironmentQuerySelector(
    canNavigate && ref && shell === null && (!remote || connected)
      ? orchestrationEnvironment.threadTitles({
          environmentId: ref.environmentId,
          input: { threadIds: [ref.threadId] },
        })
      : null,
    readThreadTitles,
  );
  if (target === null) return null;
  const { environmentId, threadId } = target.ref;
  const lookedUpTitle = titles?.[threadId];
  const title =
    shell?.title.trim() ||
    (typeof lookedUpTitle === "string" ? lookedUpTitle.trim() : "") ||
    target.title;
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
  const linkProps = {
    className:
      "min-w-0 truncate rounded-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring",
    onClick: stopRowToggle,
    onKeyDown: stopRowToggle,
    children: label.title,
  };
  const title = !linked ? (
    <span className="min-w-0 truncate">{label.title}</span>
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
          className="text-foreground"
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

export function ReasoningTraceContent({ entries }: { entries: ReadonlyArray<TimelineWorkEntry> }) {
  const { isWorking, latestRunId } = use(TimelineRowActivityCtx);
  const isStreaming = (entry: TimelineWorkEntry) =>
    isWorking && entry.runId === latestRunId && entry.toolLifecycleStatus === "inProgress";
  return (
    <WorkLogDetails followLive={entries.some(isStreaming)}>
      {entries.map((entry) => (
        <ReasoningTraceEntry key={entry.id} entry={entry} isStreaming={isStreaming(entry)} />
      ))}
    </WorkLogDetails>
  );
}

type WorkEntryRowProps = {
  workEntry: TimelineWorkEntry;
  workspaceRoot: string | undefined;
  displayLabel?: string | undefined;
  expandable?: boolean;
  groupAnchorKey?: string;
  /** A failed test run reads in the error tone, keeping its own tool icon. */
  severeFailure?: boolean | undefined;
};

export const SimpleWorkEntryRow = memo(function SimpleWorkEntryRow(props: WorkEntryRowProps) {
  const item = props.workEntry.projectedItem?.item;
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

export function ViewedImagesStrip({ images }: { readonly images: ReadonlyArray<ViewedImage> }) {
  const { threadRef, workspaceRoot, onImageExpand } = use(TimelineRowCtx);
  if (!threadRef || images.length === 0) return null;
  return (
    <div className="flex flex-wrap items-start gap-2 px-0.5" data-image-gallery>
      {images.map(({ path, pending }) => {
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
            workspaceRoot={workspaceRoot}
            maxHeightRem={10}
            className="rounded-control border-divider"
            onImageExpand={onImageExpand}
          />
        ) : null;
      })}
    </div>
  );
}

export function ViewedImagesTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "viewed-images" }>;
}) {
  return <ViewedImagesStrip images={row.images} />;
}

export function ApprovalWorkEntryRow({
  item,
}: {
  item: Extract<
    NonNullable<TimelineWorkEntry["projectedItem"]>["item"],
    { type: "approval_request" }
  >;
}) {
  const { pendingApprovals } = use(TimelineApprovalCtx);
  const pendingApproval = pendingApprovals.get(item.requestId);
  if (pendingApproval) return <TimelinePendingApprovalRow approval={pendingApproval} />;
  return <TimelineAnsweredApprovalRow item={item} />;
}

function WorkEntryLogRow(props: WorkEntryRowProps) {
  const {
    workEntry,
    workspaceRoot,
    displayLabel,
    expandable = true,
    severeFailure = false,
    groupAnchorKey,
  } = props;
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
  const groupView = use(WorkGroupViewCtx);
  const expandedEntries =
    groupView?.state.expandedEntries ?? ctx.workGroupViewState.expandedEntries;
  const [expanded, setExpanded] = useState(() => expandedEntries.has(workEntry.id));
  const syncLayout = useSyncLayout();
  const toggleExpanded = () => {
    const next = !expanded;
    if (groupView) groupView.onToggleEntry();
    else if (groupAnchorKey !== undefined) ctx.onToggleWorkEntry(groupAnchorKey);
    if (next) expandedEntries.add(workEntry.id);
    else expandedEntries.delete(workEntry.id);
    setExpanded(next);
    syncLayout();
  };
  const isReasoning = workEntry.itemType === "reasoning";
  const questionHeading = workEntry.questionAnswer
    ? getQuestionTextPreview(workEntry.questionAnswer)
    : "";
  const previewText =
    isReasoning && expanded
      ? workEntry.toolLifecycleStatus === "inProgress"
        ? gt`Thinking`
        : gt`Thought`
      : questionHeading || (displayLabel ?? workEntryDisplayLabel(workEntry, workspaceRoot, m));
  const item = workEntry.projectedItem?.item;
  const payload = workEntry.structuredPayload;
  const mcpSignInNotice =
    payload?.type === "system_notice" &&
    payload.mcpSignIn !== undefined &&
    payload.providerThreadId !== null
      ? {
          threadId: payload.threadId,
          providerThreadId: payload.providerThreadId,
          server: payload.mcpSignIn.server,
          noticeAt: DateTime.toEpochMillis(payload.updatedAt),
        }
      : null;
  const hasMcpSignIn = mcpSignInNotice !== null;
  const showWarningIndicator = workEntry.sourceActivityKind === "runtime.warning";
  const alwaysWrapLabel = hasMcpSignIn || showWarningIndicator;
  const labelOnly = item !== undefined && inspectorRepeatsLabel(item, previewText);
  const labelRef = useRef<HTMLSpanElement>(null);
  const [labelCutOff, setLabelCutOff] = useState(false);
  const wrapLabel = (expanded && labelOnly) || alwaysWrapLabel;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only layout knows whether the collapsed label fits
  useLayoutEffect(() => {
    const label = labelRef.current;
    if (!label || !labelOnly || wrapLabel || !previewText) return;
    const measure = () => setLabelCutOff(label.scrollWidth > label.clientWidth);
    measure();
    return observeResize(label, measure);
  }, [labelOnly, wrapLabel, previewText]);
  if (item?.type === "approval_request") {
    return <ApprovalWorkEntryRow item={item} />;
  }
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
            className={cn("size-4", warning ? "text-warning-foreground" : "text-destructive")}
          />
        }
        label={
          <span
            className={cn(
              "text-sm font-medium",
              warning ? "text-warning-foreground" : "text-destructive",
            )}
          >
            {label}
          </span>
        }
      >
        {!warning ? (
          <ReadableErrorBody message={item.failure.message} className="ms-7.5 py-1" />
        ) : null}
        {verificationUrl !== undefined ? (
          <div className="ms-7.5 pb-1">
            <Button
              size="xs"
              variant="secondary"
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
              variant="secondary"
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
  const iconConfig = workToneIcon(workEntry.tone);
  const showFailedIndicator =
    !showWarningIndicator && workEntryDisplayIndicatesToolFailure(workEntry);
  const showDestructiveRowStyle =
    !showWarningIndicator &&
    showFailedIndicator &&
    (severeFailure ||
      workEntrySignalsSevereFailure(workEntry) ||
      !workLogEntryIsToolLike(workEntry));
  const replacesIcon = showWarningIndicator || (showDestructiveRowStyle && !severeFailure);
  const entryIconName = replacesIcon ? "circle-alert" : workEntryIconName(workEntry);
  const entryToolIcon = replacesIcon
    ? undefined
    : (workEntry.toolIcon ?? workEntry.toolSource?.icon ?? serverIcon);
  const editItem = workEntry.projectedItem?.item ?? workEntry.structuredPayload;
  const editCounts =
    editItem?.type === "file_change" &&
    (editItem.additions !== undefined || editItem.deletions !== undefined)
      ? { additions: editItem.additions ?? 0, deletions: editItem.deletions ?? 0 }
      : null;
  const answerPreview =
    workEntry.questionAnswer && hasQuestionAnswer(workEntry.questionAnswer)
      ? getQuestionAnswerPreview(
          workEntry.questionAnswer,
          userInputRequestQuestions(workEntry.structuredPayload),
        )
      : null;
  const mcpSignIn = mcpSignInNotice ? (
    <McpSignInAction
      environmentId={ctx.activeThreadEnvironmentId}
      threadId={mcpSignInNotice.threadId}
      providerThreadId={mcpSignInNotice.providerThreadId}
      server={mcpSignInNotice.server}
      noticeAt={mcpSignInNotice.noticeAt}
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
  const viewedImagePath = workEntryViewedImagePath(workEntry);
  const shownImage = workEntriesViewedImages([workEntry])[0];
  const viewedImage =
    shownImage && threadRef
      ? resolveViewedImageAsset(shownImage.path, { threadId: threadRef.threadId, workspaceRoot })
      : null;
  const groupViewedImages = groupView?.viewedImages;
  // Images in this entry's expanded body page through the group's viewed images.
  const expandImage = groupViewedImages
    ? (preview: ExpandedImagePreview) =>
        onImageExpand(workGroupImageGallery(groupViewedImages, viewedImagePath, preview))
    : onImageExpand;
  const inspectedItem =
    plainOutput === undefined &&
    workEntry.projectedItem &&
    v2ItemInspectorHasContent(workEntry.projectedItem.item)
      ? workEntry.projectedItem
      : undefined;
  // Check the body before offering a disclosure, including for non-projected entries.
  // A file search details only what its inspector shows; its text body repeats the row label.
  const expandedBody =
    (expanded || !inspectedItem) &&
    !isReasoning &&
    workEntry.projectedItem?.item.type !== "file_search"
      ? plainOutput !== undefined
        ? plainOutput
        : buildToolCallExpandedBody(workEntry, workspaceRoot, previewText, m)
      : null;
  const plainBody = expandedBody ? (
    <pre className={WORK_LOG_OUTPUT_CLASS_NAME}>{expandedBody}</pre>
  ) : null;
  const showsPlainToolOutput =
    plainOutput !== undefined &&
    item !== undefined &&
    (turnItemNeedsDetailFetch(item) ||
      (fileRead && item.type === "dynamic_tool" && item.output != null));
  // An item whose details repeat its row expands only to show the label the row cuts off.
  const canExpandProjectedItem =
    expandable &&
    !hasMcpSignIn &&
    (labelOnly
      ? !alwaysWrapLabel && (expanded || labelCutOff)
      : Boolean(
          expandedBody ||
          inspectedItem ||
          viewedImage ||
          workEntry.questionAnswer ||
          showsPlainToolOutput ||
          (isReasoning &&
            (workEntry.detail?.trim() ||
              (item?.type === "reasoning" && item.textOmitted === true))),
        ));
  const iconWrapperClass = cn(
    "flex size-3.5 items-center justify-center",
    showWarningIndicator
      ? "text-warning-foreground"
      : showDestructiveRowStyle
        ? "text-error-foreground"
        : showFailedIndicator
          ? failedToolIconClassName
          : workEntry.tone === "error"
            ? iconConfig.className
            : "text-dim-foreground",
  );
  const headingClass = showWarningIndicator
    ? "text-label text-warning-foreground"
    : showDestructiveRowStyle
      ? "font-medium text-destructive"
      : workLogEntryIsToolLike(workEntry)
        ? "text-secondary-label"
        : "text-foreground/80";
  const threadLabel = isReasoning ? null : threadReadLabel(previewText, workEntry, threadTarget, m);
  const accessiblePreview = [
    [threadLabel?.text ?? previewText, answerPreview].filter(Boolean).join(": "),
    editCounts
      ? gt`${plural(
          { additions: editCounts.additions },
          {
            one: part`${{ additions: editCounts.additions }} addition`,
            other: part`${{ additions: editCounts.additions }} additions`,
          },
        )}, ${plural(
          { deletions: editCounts.deletions },
          {
            one: part`${{ deletions: editCounts.deletions }} deletion`,
            other: part`${{ deletions: editCounts.deletions }} deletions`,
          },
        )}`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  const accessibleDisplayText = showFailedIndicator
    ? gt`${{ label: accessiblePreview }}, tool call failed`
    : accessiblePreview;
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
      onClick={canExpandProjectedItem ? toggleExpanded : undefined}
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
            className="block size-3.5 shrink-0 stroke-2"
            muted
          />
        </span>
      }
      label={
        <div className="min-w-0 flex-1 overflow-hidden">
          <p className="flex min-w-0 w-full items-baseline gap-1.25 text-body">
            <span
              ref={labelRef}
              onClick={
                wrapLabel
                  ? (event) => {
                      const selection = window.getSelection();
                      if (
                        selection &&
                        !selection.isCollapsed &&
                        event.currentTarget.contains(selection.anchorNode)
                      ) {
                        event.stopPropagation();
                      }
                    }
                  : undefined
              }
              className={cn(
                answerPreview || editCounts ? "min-w-0" : "min-w-0 flex-1",
                wrapLabel ? "whitespace-pre-wrap select-text! wrap-break-word" : "truncate",
                headingClass,
              )}
            >
              {isReasoning && !expanded ? (
                <ChatMarkdown
                  inline
                  text={sliceThoughtPreviewSource(workEntry.detail ?? previewText)}
                  cwd={ctx.markdownCwd}
                  parseRawHtml={false}
                  extensions={
                    workEntry.toolLifecycleStatus === "inProgress"
                      ? thoughtPreviewMarkdown(gt`Thinking`)
                      : thoughtPreviewMarkdown(gt`Thought`)
                  }
                />
              ) : threadLabel ? (
                <ThreadReadLabel label={threadLabel} linked={ctx.threadRef !== null} />
              ) : (
                previewText
              )}
              {workEntry.itemType === "command_execution" &&
              workEntry.command?.trim() &&
              workEntry.toolLifecycleStatus === "inProgress" ? (
                <RunningFor
                  startedAt={workEntry.createdAt}
                  environmentId={ctx.activeThreadEnvironmentId}
                />
              ) : null}
            </span>
            {editCounts ? (
              <span
                aria-hidden
                className="shrink-0 font-sans text-body text-dim-foreground tabular-nums"
              >
                +{editCounts.additions} −{editCounts.deletions}
              </span>
            ) : null}
            {answerPreview ? (
              <span
                className={cn(
                  "min-w-0 truncate",
                  !expanded &&
                    workEntry.questionAnswer &&
                    hasQuestionAnswer(workEntry.questionAnswer)
                    ? "text-foreground"
                    : "text-muted-foreground",
                )}
              >
                {answerPreview}
              </span>
            ) : null}
          </p>
        </div>
      }
      trailing={
        <>
          {workEntry.repeatCount !== undefined && workEntry.repeatCount > 1 ? (
            <span
              data-work-entry-repeat-count={workEntry.repeatCount}
              aria-label={gt`Repeated ${{ count: workEntry.repeatCount }} times`}
              className="inline-flex h-6 shrink-0 items-center text-caption text-dim-foreground tabular-nums"
            >
              ×{workEntry.repeatCount}
            </span>
          ) : null}
          {mcpSignIn}
          {createdThread ? (
            <button
              type="button"
              className="shrink-0 rounded-sm text-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
          {notifiedSubagentThreadId ? (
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
          {canExpandProjectedItem ? <span aria-hidden className="size-3 shrink-0" /> : null}
        </>
      }
    >
      {expanded && workEntry.questionAnswer ? (
        <QuestionAnswerHistory
          answer={workEntry.questionAnswer}
          questions={userInputRequestQuestions(workEntry.structuredPayload)}
        />
      ) : null}
      {expanded && isReasoning ? <ReasoningTraceContent entries={[workEntry]} /> : null}
      {expanded &&
      !isReasoning &&
      !labelOnly &&
      !workEntry.questionAnswer &&
      canExpandProjectedItem &&
      (expandedBody || inspectedItem || viewedImage || showsPlainToolOutput) ? (
        <WorkLogDetails kind={item?.type === "file_change" ? "compact-panel" : "panel"}>
          {viewedImage && threadRef ? (
            <ChatMarkdownAssetImage
              environmentId={threadRef.environmentId}
              resource={viewedImage.resource}
              pending={shownImage?.pending}
              alt={viewedImage.alt}
              srcFragment={viewedImage.srcFragment}
              workspaceRoot={workspaceRoot}
              maxHeightRem={16}
              onImageExpand={expandImage}
            />
          ) : null}
          {inspectedItem ? (
            <V2ItemInspector
              projectedItem={inspectedItem}
              environmentId={ctx.activeThreadEnvironmentId}
              cwd={ctx.markdownCwd}
              workspaceRoot={workspaceRoot}
              onOpenToolDiff={ctx.onOpenToolDiff}
              onImageExpand={expandImage}
              source={ctx.turnItemSource}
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
              showImages={viewedImage === null}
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

const questionAnswerTextSizeClassName = "text-sm";

function QuestionAnswerHistory({
  answer,
  questions,
}: {
  answer: import("@t3tools/contracts").UserInputAttachmentAnswerPayload;
  questions: ReturnType<typeof userInputRequestQuestions>;
}) {
  const { activeThreadEnvironmentId } = use(TimelineRowCtx);
  const attachments = Object.values(answer.attachmentsByQuestionId).flat();
  const resources = attachments.map((attachment) => ({
    _tag: "attachment" as const,
    attachmentId: attachment.id,
  }));
  const urls = useAssetUrls(activeThreadEnvironmentId, resources);
  return (
    <div className="ms-7.5 mt-2 space-y-2" onClick={stopRowToggle}>
      {[
        ...new Set([
          ...Object.keys(answer.questionTextById ?? {}),
          ...Object.keys(answer.answers),
          ...Object.keys(answer.attachmentsByQuestionId),
        ]),
      ].map((questionId) => {
        const answerText = getQuestionAnswerText(
          answer.answers[questionId],
          questions?.find((question) => question.id === questionId),
        );
        return (
          <div key={questionId} className="space-y-1">
            {answer.questionTextById?.[questionId] ? (
              <p
                className={cn(
                  questionAnswerTextSizeClassName,
                  "whitespace-pre-wrap text-muted-foreground",
                )}
              >
                {answer.questionTextById[questionId]}
              </p>
            ) : null}
            {answerText ? (
              <p
                className={cn(
                  questionAnswerTextSizeClassName,
                  "ms-3 whitespace-pre-wrap text-muted-foreground",
                )}
              >
                {answerText}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {(answer.attachmentsByQuestionId[questionId] ?? []).map((attachment) => {
                const url = urls[attachments.indexOf(attachment)];
                return (
                  <a
                    key={attachment.id}
                    href={url ?? undefined}
                    target="_blank"
                    rel="noreferrer"
                    className={cn(questionAnswerTextSizeClassName, "underline")}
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
  const handlers = trigger((intent) => props.onOpenThread(props.threadId, undefined, intent));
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
