import { useAtomValue } from "@effect/atom-react";
import { useSyncLayout } from "@legendapp/list/react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { notificationChildThreadId } from "@t3tools/client-runtime/state/thread-execution";
import { threadPullRequestKeysEqual } from "@t3tools/client-runtime/thread-pull-requests";
import {
  describeWake,
  wakeMessageBody,
  type Wake,
  type WakeFact,
  type WakePullRequest,
  type WakeTone,
} from "@t3tools/client-runtime/work-log/wake";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type {
  EnvironmentId,
  OrchestrationV2TurnItem,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  BellIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleXIcon,
  EyeOffIcon,
  MessageSquareIcon,
  type LucideIcon,
} from "lucide-react";
import { use, useState, type KeyboardEvent } from "react";

import { cn } from "~/lib/utils";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { PULL_REQUEST_CHIP_KINDS, PullRequestChip } from "../contextChipParts";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { InlineButton } from "../ui/button";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { TimelineRowCtx, type TimelineWorkEntry, WorkGroupViewCtx } from "./timelineRowContext";
import { ToolActivityIconView } from "./TimelineToolActivityIcon";
import { workEntryIconName } from "./TimelineWorkEntryRow.logic";
import { V2ItemInspector } from "./V2ItemInspector";
import { WORK_LOG_OUTPUT_CLASS_NAME, WorkLogDetails, WorkLogRow, WorkLogVerb } from "./WorkLog";

type NotificationItem = Extract<OrchestrationV2TurnItem, { type: "notification" }>;

const TONE_TEXT: Record<WakeTone, string> = {
  success: "text-success-foreground",
  failure: "text-error-foreground",
  warning: "text-warning-foreground",
  neutral: "text-foreground/80",
};

const OUTCOME_ICON: Record<Exclude<WakeTone, "neutral">, LucideIcon> = {
  success: CircleCheckIcon,
  failure: CircleXIcon,
  warning: CircleAlertIcon,
};

const FACT_ICON: Record<WakeFact["kind"], LucideIcon> = {
  "checks-failed": CircleXIcon,
  "checks-passed": CircleCheckIcon,
  "checks-finished": CircleXIcon,
  "checks-awaiting-approval": CircleDotIcon,
  remarks: MessageSquareIcon,
  "no-checks": CircleDotIcon,
  conflicting: PullRequestGlyph.conflicting,
  "needs-rebase": CircleAlertIcon,
  "merge-queue-removed": CircleXIcon,
  merged: PullRequestGlyph.merged,
  closed: PullRequestGlyph.closed,
  "stopped-watching": EyeOffIcon,
  other: CircleDotIcon,
};

// Past the first fact, words give way to their icons when the pane is too narrow; the row's name keeps them.
const FACT_WORDS_FIT: Record<number, string> = {
  2: "@max-[16rem]/wake-facts:hidden",
  3: "@max-[24rem]/wake-facts:hidden",
  4: "@max-[32rem]/wake-facts:hidden",
};

const stopRowToggle = (event: { stopPropagation: () => void }) => event.stopPropagation();

/**
 * The row a turn starts with when something other than the user started it: a background
 * command, an agent, a watched pull request, T3 Code itself. It says what happened, outcome
 * first, and opens to what the server sent.
 */
export function TimelineWakeRow({
  workEntry,
  item,
}: {
  workEntry: TimelineWorkEntry;
  item: NotificationItem;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const wake = describeWake(item, m);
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
  const spoken =
    wake.pullRequests.length > 0
      ? wake.pullRequests
          .map(({ number, facts }) => `#${number}: ${facts.map((fact) => fact.label).join(", ")}`)
          .join("; ")
      : [wake.headline, wake.subject].filter(Boolean).join(": ");
  return (
    <WorkLogRow
      data-work-entry-id={workEntry.id}
      data-v2-item-type="notification"
      data-wake-source={wake.source}
      data-wake-tone={wake.tone}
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
      icon={<WakeIcon wake={wake} workEntry={workEntry} />}
      label={
        wake.pullRequests.length > 0 ? (
          <span className="flex min-w-0 items-baseline gap-3">
            {wake.pullRequests.map((pullRequest) => (
              <WakePullRequestLine
                key={pullRequest.number}
                pullRequest={pullRequest}
                threadRef={threadRef}
              />
            ))}
          </span>
        ) : (
          <span className="flex min-w-0 items-baseline gap-1.25">
            <WorkLogVerb tone={wake.tone === "failure" ? "error" : "default"}>
              {wake.headline}
            </WorkLogVerb>
            {wake.exitCode !== null && wake.exitCode !== 0 ? (
              <span className="shrink-0 text-body text-foreground/80 tabular-nums">
                {gt`exit ${{ code: wake.exitCode }}`}
              </span>
            ) : null}
            {wake.subject ? (
              <span className="min-w-0 truncate text-body text-foreground/80">{wake.subject}</span>
            ) : null}
          </span>
        )
      }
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

function WakeIcon({ wake, workEntry }: { wake: Wake; workEntry: TimelineWorkEntry }) {
  // The chip carries the pull request's state; the bell is the wake-ups fold's mark.
  if (wake.pullRequests.length > 0) {
    return <BellIcon aria-hidden className="size-3.5 shrink-0 text-foreground/80" />;
  }
  if (wake.tone === "neutral") {
    return (
      <span className="flex size-3.5 items-center justify-center text-foreground/80">
        <ToolActivityIconView
          icon={undefined}
          fallbackName={workEntryIconName(workEntry)}
          className="block size-3.5 shrink-0 stroke-2"
          muted
        />
      </span>
    );
  }
  const Icon = OUTCOME_ICON[wake.tone];
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", TONE_TEXT[wake.tone])} />;
}

function useLinkedPullRequest(pullRequest: WakePullRequest, threadRef: ScopedThreadRef) {
  const { key } = pullRequest;
  return useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef), (shell) =>
    key === null
      ? null
      : (shell?.pullRequests.find((link) => threadPullRequestKeysEqual(link, key)) ?? null),
  );
}

function WakePullRequestLine({
  pullRequest,
  threadRef,
}: {
  pullRequest: WakePullRequest;
  threadRef: ScopedThreadRef;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const link = useLinkedPullRequest(pullRequest, threadRef);
  const label = `#${pullRequest.number}`;
  const snapshot = link?.snapshot ?? null;
  const displayState =
    snapshot === null
      ? "unknown"
      : snapshot.state === "open" && snapshot.isDraft
        ? "draft"
        : snapshot.state;
  return (
    <span className="flex min-w-0 flex-1 items-baseline gap-2">
      {link !== null && snapshot !== null ? (
        <span className="shrink-0 text-label" onClick={stopRowToggle} onKeyDown={stopRowToggle}>
          <PullRequestChip
            metadata={{
              number: pullRequest.number,
              title: snapshot.title,
              url: link.url,
              headBranch: snapshot.headBranch,
              baseBranch: snapshot.baseBranch,
              state: snapshot.state,
              isDraft: snapshot.isDraft,
            }}
            environmentId={ctx.activeThreadEnvironmentId}
            projectId={undefined}
            label={label}
            kindLabel={gt`pull request`}
            kind={PULL_REQUEST_CHIP_KINDS[displayState]}
            onOpen={ctx.openPullRequest}
          />
        </span>
      ) : (
        <WorkLogVerb>{label}</WorkLogVerb>
      )}
      <span className="@container/wake-facts flex min-w-0 flex-1 items-baseline gap-2">
        {pullRequest.facts.map((fact, index) => {
          const Icon = FACT_ICON[fact.kind];
          return (
            <span
              key={fact.label}
              className={cn("flex min-w-0 items-baseline gap-1 text-body", TONE_TEXT[fact.tone])}
            >
              <Icon aria-hidden className="size-3.5 shrink-0 self-center" />
              <span
                className={cn(
                  "min-w-0 truncate",
                  index > 0 && FACT_WORDS_FIT[Math.min(pullRequest.facts.length, 4)],
                )}
              >
                {fact.label}
              </span>
            </span>
          );
        })}
      </span>
    </span>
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
