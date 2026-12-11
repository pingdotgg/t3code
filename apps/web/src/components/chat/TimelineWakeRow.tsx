import { useAtomValue } from "@effect/atom-react";
import { useSyncLayout } from "@legendapp/list/react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { notificationChildThreadId } from "@t3tools/client-runtime/state/thread-execution";
import { threadPullRequestKeysEqual } from "@t3tools/client-runtime/thread-pull-requests";
import {
  describeWake,
  wakeMessageBody,
  wakePullRequestDetail,
  wakePullRequestText,
  wakeText,
  type Wake,
  type WakePullRequest,
} from "@t3tools/client-runtime/work-log/wake";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type {
  EnvironmentId,
  OrchestrationV2TurnItem,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { BellIcon } from "lucide-react";
import { Fragment, use, useState, type KeyboardEvent } from "react";

import { cn } from "~/lib/utils";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { InlineButton } from "../ui/button";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { preloadPullRequestDetailPanel } from "./rightPanelSurfacePreload";
import { TimelineRowCtx, type TimelineWorkEntry, WorkGroupViewCtx } from "./timelineRowContext";
import { ToolActivityIconView } from "./TimelineToolActivityIcon";
import { workEntryIconName } from "./TimelineWorkEntryRow.logic";
import { V2ItemInspector } from "./V2ItemInspector";
import { WORK_LOG_OUTPUT_CLASS_NAME, WorkLogDetails, WorkLogRow } from "./WorkLog";

type NotificationItem = Extract<OrchestrationV2TurnItem, { type: "notification" }>;

const stopRowToggle = (event: { stopPropagation: () => void }) => event.stopPropagation();

/**
 * The row a turn starts with when something other than the user started it: a background
 * command, an agent, a watched pull request, T3 Code itself. At rest it is one dim line of
 * text that truncates; it opens to what the server sent.
 */
export function TimelineWakeRow({
  workEntry,
  item,
}: {
  workEntry: TimelineWorkEntry;
  item: NotificationItem;
}) {
  const ctx = use(TimelineRowCtx);
  const m = useMessages();
  const wake = describeWake(item, m);
  const text = wakeText(wake, m);
  const threadRef = scopeThreadRef(ctx.activeThreadEnvironmentId, item.threadId);
  const groupView = use(WorkGroupViewCtx);
  const expandedEntries =
    groupView?.state.expandedEntries ?? ctx.workGroupViewState.expandedEntries;
  const [expanded, setExpanded] = useState(() => expandedEntries.has(workEntry.id));
  const syncLayout = useSyncLayout();
  const toggleExpanded = () => {
    const next = !expanded;
    if (groupView) groupView.onToggleEntry();
    if (next) expandedEntries.add(workEntry.id);
    else expandedEntries.delete(workEntry.id);
    setExpanded(next);
    syncLayout();
  };
  const childThreadId = notificationChildThreadId(item.source);
  // Several pull requests read as a count on the line; the name still lists each one.
  const spoken =
    wake.pullRequests.length > 1
      ? [text, ...wake.pullRequests.map((pr) => wakePullRequestText(pr, m))].join("; ")
      : text;
  return (
    <WorkLogRow
      data-work-entry-id={workEntry.id}
      data-v2-item-type="notification"
      data-wake-source={wake.source}
      onClick={toggleExpanded}
      toggle={{
        role: "button",
        tabIndex: 0,
        "aria-label": spoken,
        "aria-expanded": expanded,
        onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
          if (
            event.target === event.currentTarget &&
            (event.key === "Enter" || event.key === " ")
          ) {
            event.preventDefault();
            toggleExpanded();
          }
        },
      }}
      icon={
        wake.pullRequests.length > 0 ? (
          <BellIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        ) : (
          <span className="flex size-3.5 items-center justify-center text-icon-muted">
            <ToolActivityIconView
              icon={undefined}
              fallbackName={workEntryIconName(workEntry)}
              className="block size-3.5 shrink-0 stroke-2"
              muted
            />
          </span>
        )
      }
      // Main draws this line at foreground/80, the floor for its contrast.
      label={<span className="block truncate text-foreground/80">{text}</span>}
      trailing={
        childThreadId !== undefined ? (
          <NotifiedSubagentOpenButton
            threadId={childThreadId}
            onOpenThread={ctx.onOpenThread}
            onKeyDown={stopRowToggle}
          />
        ) : null
      }
    >
      {expanded ? (
        <WakeDetails wake={wake} item={item} workEntry={workEntry} threadRef={threadRef} />
      ) : null}
    </WorkLogRow>
  );
}

function useLinkedPullRequest(pullRequest: WakePullRequest, threadRef: ScopedThreadRef) {
  const { key } = pullRequest;
  return useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef), (shell) =>
    key === null
      ? null
      : (shell?.pullRequests.find((link) => threadPullRequestKeysEqual(link, key)) ?? null),
  );
}

/** One pull request in the opened row: its number as a link, then its facts in words. */
function WakePullRequestLine({
  pullRequest,
  threadRef,
  detail,
}: {
  pullRequest: WakePullRequest;
  threadRef: ScopedThreadRef;
  detail: string | null;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const link = useLinkedPullRequest(pullRequest, threadRef);
  const label = `#${pullRequest.number}`;
  const kind = gt`pull request`;
  const title = link?.snapshot?.title ?? label;
  const url = link?.url;
  return (
    <li className="flex min-w-0 flex-col gap-1">
      <p className="min-w-0 text-body text-foreground/80">
        {url !== undefined ? (
          <InlineButton
            tone="link"
            aria-label={gt`Open ${{ kind }} ${{ label }}: ${{ title }}`}
            onPointerEnter={preloadPullRequestDetailPanel}
            onFocus={preloadPullRequestDetailPanel}
            onClick={(event) => ctx.openPullRequest(event, url)}
            onAuxClick={(event) => ctx.openPullRequest(event, url)}
          >
            {label}
          </InlineButton>
        ) : (
          label
        )}{" "}
        {pullRequest.facts.map((fact, index) => (
          <Fragment key={fact.label}>
            {index > 0 ? ", " : null}
            <span className={cn(fact.failed && "text-error-foreground")}>{fact.label}</span>
          </Fragment>
        ))}
      </p>
      {detail !== null ? <pre className={WORK_LOG_OUTPUT_CLASS_NAME}>{detail}</pre> : null}
    </li>
  );
}

/** What the server sent with the wake: read off the thread only once the row is opened. */
function WakeDetails({
  wake,
  item,
  workEntry,
  threadRef,
}: {
  wake: Wake;
  item: NotificationItem;
  workEntry: TimelineWorkEntry;
  threadRef: ScopedThreadRef;
}) {
  const ctx = use(TimelineRowCtx);
  const text = useAtomValue(environmentThreadDetails.threadAtom(threadRef), (thread) =>
    item.runId === null
      ? null
      : (thread?.projection.messages.find(
          (message) =>
            message.runId === item.runId && message.notification?.summary === item.summary,
        )?.text ?? null),
  );
  if (wake.pullRequests.length > 0) {
    return (
      <WorkLogDetails kind="panel">
        <ul data-wake-pull-requests className="flex min-w-0 flex-col gap-2">
          {wake.pullRequests.map((pullRequest) => (
            <WakePullRequestLine
              key={pullRequest.number}
              pullRequest={pullRequest}
              threadRef={threadRef}
              detail={wakePullRequestDetail(text, pullRequest.number)}
            />
          ))}
        </ul>
      </WorkLogDetails>
    );
  }
  const body = wakeMessageBody(wake, text);
  return (
    <WorkLogDetails kind="panel">
      {body === null ? (
        workEntry.projectedItem ? (
          <V2ItemInspector
            projectedItem={workEntry.projectedItem}
            environmentId={ctx.activeThreadEnvironmentId}
            cwd={ctx.markdownCwd}
            workspaceRoot={undefined}
            onOpenToolDiff={ctx.onOpenToolDiff}
            onImageExpand={ctx.onImageExpand}
            source={ctx.turnItemSource}
          />
        ) : null
      ) : (
        <pre className={WORK_LOG_OUTPUT_CLASS_NAME}>{body}</pre>
      )}
    </WorkLogDetails>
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
