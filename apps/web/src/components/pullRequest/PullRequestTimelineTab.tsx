import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type {
  EnvironmentId,
  PullRequestActor,
  PullRequestCommit,
  PullRequestDetailView,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  GitCommitHorizontalIcon,
  MessageSquarePlusIcon,
  UserPlusIcon,
  XIcon,
} from "lucide-react";
import { Select, T, useGT, useMessages, Var, select, plural, part } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { cn } from "~/lib/utils";
import { useRelativeTimeState } from "~/hooks/useRelativeTimeState";

import { holdScrollTop } from "./holdLinkedNodeInView";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  buildPullRequestRail,
  isPullRequestVerdictStale,
  newestPullRequestCommitAt,
  pullRequestBodyPreview,
  visibleBody,
  type PullRequestChatSubject,
  type PullRequestRailEntry,
} from "./pullRequestDetail.logic";
import { PullRequestMarkdown } from "./PullRequestMarkdown";
import {
  PullRequestActorAvatar,
  PullRequestReviewOutcomeIcon,
  pullRequestReviewOutcomeStaleLabel,
  pullRequestReviewOutcomeVerb,
  pullRequestReviewOutcomeToneClassName,
} from "./pullRequestPresentation";
import { PullRequestGlyph } from "./pullRequestIcons";
import { changeRequestTermKind } from "./changeRequestTerm";

type OpenOnHost = (
  url: string,
  event: { readonly metaKey: boolean; readonly ctrlKey: boolean; readonly button?: number },
) => void;

function TimelineRelativeTime({ timestamp }: { timestamp: string }) {
  const relative = useRelativeTimeState(timestamp);
  return relative.status === "relative" ? relative.value : null;
}

/** The round marker on the rail, holding the entry's own icon. */
function RailMarker({
  children,
  className,
}: {
  children: ReactNode;
  className?: string | undefined;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "absolute top-0 left-0 z-10 flex size-6 items-center justify-center rounded-full surface-pill text-dim-foreground",
        className,
      )}
    >
      {children}
    </span>
  );
}

function RailRow({
  marker,
  markerClassName,
  children,
  at,
  body,
}: {
  marker: ReactNode;
  markerClassName?: string;
  children: ReactNode;
  at: string;
  body?: ReactNode;
}) {
  return (
    <li className="relative min-h-6 pb-2.5 pl-8.5 [contain-intrinsic-block-size:34px] [content-visibility:auto]">
      <RailMarker {...(markerClassName ? { className: markerClassName } : {})}>{marker}</RailMarker>
      <div className="flex min-h-6 min-w-0 items-center gap-2 text-body">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
          {children}
        </div>
        <SharedTooltipTrigger
          render={<time dateTime={at} className="shrink-0 text-meta text-muted-foreground" />}
          label={new Date(at).toLocaleString()}
        >
          <TimelineRelativeTime timestamp={at} />
        </SharedTooltipTrigger>
      </div>
      {body}
    </li>
  );
}

function Actor({ actor }: { actor: PullRequestActor | null }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <PullRequestActorAvatar actor={actor} />
      <span className="truncate font-medium text-foreground">{actor?.login ?? "ghost"}</span>
    </span>
  );
}

function Verb({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("text-muted-foreground", className)}>{children}</span>;
}

/** "✓ 4/4": how the commit's own checks came out, where the host rolls them up per commit. */
function CommitChecksPill({ checks }: { checks: NonNullable<PullRequestCommit["checks"]> }) {
  const gt = useGT();
  const variant =
    checks.state === "passing" ? "success" : checks.state === "failing" ? "error" : "warning";
  return (
    <Badge variant={variant}>
      {checks.state === "passing" ? (
        <CheckIcon aria-hidden />
      ) : checks.state === "failing" ? (
        <XIcon aria-hidden />
      ) : null}
      <span className="font-mono tabular-nums">
        {checks.passed}/{checks.total}
      </span>
      <span className="sr-only">
        {" "}
        {checks.state === "passing"
          ? gt`checks passed`
          : checks.state === "failing"
            ? gt`checks, some failing`
            : gt`checks, some still running`}
      </span>
    </Badge>
  );
}

/** A review's text, one quiet line until opened. */
function ReviewRailBody({
  body,
  cwd,
  environmentId,
  threadRef,
  defaultOpen,
  open,
  onOpenChange,
  subject = "review",
}: {
  body: string;
  cwd: string;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef | null;
  defaultOpen: boolean;
  open: boolean | undefined;
  onOpenChange: (open: boolean) => void;
  subject?: "review" | "description";
}) {
  const gt = useGT();
  const expanded = open ?? defaultOpen;
  return (
    <Collapsible open={expanded} onOpenChange={onOpenChange}>
      <CollapsibleTrigger
        variant="muted"
        aria-label={
          subject === "description"
            ? expanded
              ? gt`Hide description`
              : gt`Show description`
            : expanded
              ? gt`Hide review text`
              : gt`Show review text`
        }
        className="w-full min-w-0 gap-1 text-left"
      >
        <span className="min-w-0 flex-1 truncate">
          {expanded ? null : pullRequestBodyPreview(body)}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-180")}
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        {expanded ? (
          <div className="pb-1 text-body text-muted-foreground">
            <PullRequestMarkdown
              text={body}
              cwd={cwd}
              environmentId={environmentId}
              threadRef={threadRef}
            />
          </div>
        ) : null}
      </CollapsiblePanel>
    </Collapsible>
  );
}

function RailEntry({
  entry,
  detail,
  environmentId,
  threadRef,
  newestCommitAt,
  onOpenCommit,
  onOpenCode,
  onOpenHost,
  onAddToChat,
  defaultOpen,
  open,
  onOpenChange,
}: {
  entry: PullRequestRailEntry;
  detail: PullRequestDetailView;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef | null;
  newestCommitAt: string | null;
  onOpenCommit: (oid: string) => void;
  onOpenCode?: ((path: string) => void) | undefined;
  onOpenHost: OpenOnHost;
  /** Absent where there is no composer beside the panel to add a remark to. */
  onAddToChat?: ((subject: PullRequestChatSubject) => void) | undefined;
  defaultOpen: boolean;
  open: boolean | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const term = changeRequestTermKind(sourceControlClients.get(detail.provider).changeRequest);
  switch (entry.kind) {
    case "opened":
      return (
        <RailRow
          at={entry.at}
          marker={<PullRequestGlyph.pullRequest className="size-3.5" />}
          body={
            defaultOpen || open !== undefined ? (
              visibleBody(detail.body) ? (
                <ReviewRailBody
                  body={detail.body}
                  cwd={detail.workspaceRoot}
                  environmentId={environmentId}
                  threadRef={threadRef}
                  defaultOpen={defaultOpen}
                  open={open}
                  onOpenChange={onOpenChange}
                  subject="description"
                />
              ) : null
            ) : null
          }
        >
          {/* A long login gives way first; the verb keeps its line and truncates only when the pane is narrower. */}
          <span className="flex min-w-0 items-center gap-1.5">
            <T>
              <Var>
                <Actor actor={entry.actor} />
              </Var>{" "}
              <Verb className="max-w-full shrink-0 truncate">
                opened this{" "}
                <Select value={term} mr="merge request" cr="change request">
                  pull request
                </Select>
              </Verb>
            </T>
          </span>
        </RailRow>
      );
    case "merged":
      return (
        <RailRow
          at={entry.at}
          marker={<PullRequestGlyph.merged className="size-3.5" />}
          markerClassName="text-merged-foreground"
        >
          <span className="font-medium text-foreground">
            {gt`${select(
              { term },
              {
                mr: "Merge request",
                cr: "Change request",
                other: "Pull request",
              },
            )} merged`}
          </span>
        </RailRow>
      );
    case "closed":
      return (
        <RailRow
          at={entry.at}
          marker={<PullRequestGlyph.closed className="size-3.5" />}
          markerClassName="text-error-foreground"
        >
          <span className="font-medium text-foreground">
            {gt`${select(
              { term },
              {
                mr: "Merge request",
                cr: "Change request",
                other: "Pull request",
              },
            )} closed`}
          </span>
        </RailRow>
      );
    case "commit": {
      const { commit } = entry;
      const author = commit.authors?.[0] ?? null;
      return (
        <li className="relative min-h-6 pb-2.5 pl-8.5 [contain-intrinsic-block-size:34px] [content-visibility:auto]">
          <RailMarker>
            <GitCommitHorizontalIcon className="size-3.5" />
          </RailMarker>
          <button
            type="button"
            aria-label={gt`View commit ${{ sha: commit.oid }}`}
            onClick={() => onOpenCommit(commit.oid)}
            className="group flex min-h-6 w-full min-w-0 cursor-pointer items-center gap-2 rounded-row text-left text-body outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {/* A subject too long for the line wraps; the avatar, sha, checks and time stay on its first line. */}
            <span className="flex min-w-0 flex-1 items-start gap-2">
              {author ? (
                <span className="flex h-lh shrink-0 items-center">
                  <PullRequestActorAvatar actor={author} />
                </span>
              ) : null}
              <span className="min-w-0 flex-1 break-words text-foreground group-hover:underline">
                {commit.messageHeadline || gt`Untitled commit`}
              </span>
              <span className="flex h-lh shrink-0 items-center gap-2">
                <code className="font-mono text-meta text-muted-foreground">
                  {commit.oid.slice(0, 7)}
                </code>
                {commit.checks ? <CommitChecksPill checks={commit.checks} /> : null}
                <time dateTime={entry.at} className="text-meta text-muted-foreground">
                  <TimelineRelativeTime timestamp={entry.at} />
                </time>
              </span>
            </span>
          </button>
        </li>
      );
    }
    case "review-request":
      return (
        <RailRow at={entry.at} marker={<UserPlusIcon className="size-3.5" />}>
          {entry.again ? (
            <T>
              <Var>
                <Actor actor={entry.actor} />
              </Var>{" "}
              <Verb>re-requested review from</Verb>{" "}
              <Var>
                {entry.reviewers.map((reviewer) => (
                  <Actor key={reviewer.login} actor={reviewer} />
                ))}
              </Var>
            </T>
          ) : (
            <T>
              <Var>
                <Actor actor={entry.actor} />
              </Var>{" "}
              <Verb>requested review from</Verb>{" "}
              <Var>
                {entry.reviewers.map((reviewer) => (
                  <Actor key={reviewer.login} actor={reviewer} />
                ))}
              </Var>
            </T>
          )}
        </RailRow>
      );
    case "review": {
      const reviewUrl = entry.comment.url;
      const stale = isPullRequestVerdictStale(entry.at, newestCommitAt);
      const body = visibleBody(entry.comment.body);
      const first = entry.threads[0];
      const unresolved = entry.threads.filter((thread) => !thread.isResolved).length;
      const verb = pullRequestReviewOutcomeVerb(entry.outcome, resolve);
      return (
        <li className="relative min-h-6 pb-2.5 pl-8.5 [contain-intrinsic-block-size:48px] [content-visibility:auto]">
          <RailMarker
            className={stale ? undefined : pullRequestReviewOutcomeToneClassName(entry.outcome)}
          >
            <PullRequestReviewOutcomeIcon outcome={entry.outcome} className="size-3.5" />
          </RailMarker>
          <div className="flex min-h-6 min-w-0 items-center gap-2 text-body">
            <h2 className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
              <Actor actor={entry.comment.author} />
              <SharedTooltipTrigger
                disabled={!stale}
                render={<span className="text-muted-foreground" />}
                label={pullRequestReviewOutcomeStaleLabel(entry.outcome, resolve)}
              >
                {verb}
                {stale ? <span className="sr-only">{gt`, before the latest commits`}</span> : null}
              </SharedTooltipTrigger>
            </h2>
            {body && onAddToChat ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Add to chat`}
                    onClick={() => onAddToChat({ kind: "comment", comment: entry.comment })}
                  />
                }
                label={
                  <>
                    <T>Add to chat</T>
                  </>
                }
              >
                <MessageSquarePlusIcon className="size-3" />
              </SharedTooltipTrigger>
            ) : null}
            {reviewUrl ? (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Open review on host`}
                onClick={(event) => onOpenHost(reviewUrl, event)}
              >
                <ExternalLinkIcon className="size-3" />
              </Button>
            ) : null}
            <time dateTime={entry.at} className="shrink-0 text-meta text-muted-foreground">
              <TimelineRelativeTime timestamp={entry.at} />
            </time>
          </div>
          {body ? (
            <ReviewRailBody
              body={body}
              cwd={detail.workspaceRoot}
              environmentId={environmentId}
              threadRef={threadRef}
              defaultOpen={defaultOpen}
              open={open}
              onOpenChange={onOpenChange}
            />
          ) : null}
          {first ? (
            <button
              type="button"
              disabled={!onOpenCode}
              onClick={() => onOpenCode?.(first.path)}
              className="group mt-1 flex w-full min-w-0 text-left outline-none"
            >
              <span className="flex w-full min-w-0 items-center gap-2 rounded-row text-body text-muted-foreground group-hover:text-foreground group-focus-visible:ring-2 group-focus-visible:ring-inset group-focus-visible:ring-ring">
                <span className="inline-flex min-w-0 items-center gap-1.5 rounded-kbd border border-border px-1.5 py-0.5 font-mono text-meta">
                  <FileCodeIcon aria-hidden className="size-3.5 shrink-0" />
                  <span className="truncate">
                    {first.path}
                    {first.line ? `:${first.line}` : ""}
                  </span>
                </span>
                <span className="shrink-0">
                  {gt`${plural(
                    { count: entry.threads.length },
                    {
                      one: part`${{ count: entry.threads.length }} thread`,
                      other: part`${{ count: entry.threads.length }} threads`,
                    },
                  )}`}
                </span>
                <span className="flex-1" />
                {unresolved > 0 ? (
                  <Badge variant="warning">
                    <T context="review thread state">Unresolved</T>
                  </Badge>
                ) : (
                  <span className="inline-flex shrink-0 items-center gap-1">
                    <CheckIcon aria-hidden className="size-3.5 text-success-foreground" />
                    <T context="review thread state">Resolved</T>
                  </span>
                )}
                <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
              </span>
            </button>
          ) : null}
        </li>
      );
    }
  }
}

const LAST_SEEN_KEY_PREFIX = "t3code:pull-request-timeline-seen:";
// The stamp each pull request had when this page first showed its timeline. The tab remounts as
// its activity reloads, so the divider reads from here and stays put until the next page load.
const lastSeenBaselines = new Map<string, number | null>();

function getTimelineLastSeen(key: string): number | null {
  if (!lastSeenBaselines.has(key)) {
    let stored: number | null = null;
    try {
      const value = Number(window.localStorage.getItem(key));
      stored = value > 0 ? value : null;
    } catch {
      // Unreadable storage reads as never seen.
    }
    lastSeenBaselines.set(key, stored);
  }
  return lastSeenBaselines.get(key) ?? null;
}

/** When this browser last showed the pull request's timeline, before the current page load. */
function useTimelineLastSeen(url: string): number | null {
  const key = LAST_SEEN_KEY_PREFIX + url;
  const lastSeen = getTimelineLastSeen(key);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Record timeline visits in browser storage on mount and unmount.
  useEffect(() => {
    const stamp = () => {
      try {
        window.localStorage.setItem(key, String(Date.now()));
      } catch {
        // Private mode or a full quota: the divider just doesn't come back next time.
      }
    };
    stamp();
    return stamp;
  }, [key]);
  return lastSeen;
}

/** Splits entries seen last time from the ones that landed since. */
function NewSinceDivider({ lastSeen }: { lastSeen: number }) {
  const gt = useGT();
  const relative = useRelativeTimeState(new Date(lastSeen).toISOString());
  const relativeLabel =
    relative.status === "relative"
      ? relative.suffix === null
        ? relative.value
        : `${relative.value} ${relative.suffix}`
      : "";
  return (
    <li
      aria-label={gt`New since you looked ${{ time: relativeLabel }}`}
      className="relative z-10 flex items-center gap-2 pb-3.5"
    >
      <span aria-hidden className="h-px flex-1 bg-info/40" />
      <Badge variant="info">
        <T>New since you looked</T>
      </Badge>
      {relativeLabel ? (
        <span className="shrink-0 text-meta text-info-foreground">{relativeLabel}</span>
      ) : null}
      <span aria-hidden className="h-px flex-1 bg-info/40" />
    </li>
  );
}

// Session-only: switching threads unmounts the panel, and the Timeline comes back where it was left.
const timelineScrollTopByScopeKey = new Map<string, number>();
// Opened and closed review bodies, by row key: their height decides where a scroll position lands.
const timelineDisclosureByScopeKey = new Map<string, Map<string, boolean>>();

export function PullRequestTimelineTab({
  scrollerRef,
  detail,
  environmentId,
  threadRef = null,
  order,
  onOpenCommit,
  onOpenCode,
  onAddToChat,
}: {
  scrollerRef?: (node: HTMLElement | null) => void;
  detail: PullRequestDetailView;
  environmentId: EnvironmentId;
  threadRef?: ScopedThreadRef | null;
  order: "newest" | "oldest";
  onOpenCommit: (oid: string) => void;
  /** Opens the Code tab, where a review's line threads are read in place. */
  onOpenCode?: (path: string) => void;
  /** Absent where there is no composer beside the panel to add a remark to. */
  onAddToChat?: (subject: PullRequestChatSubject) => void;
}) {
  const entries = buildPullRequestRail(detail);
  const defaultOpen = entries.length <= 3;
  // Each order has its own position: the same offset would land on other events.
  const viewKey = `${environmentId}:${detail.url}:${order}`;
  const disclosureKey = `${environmentId}:${detail.url}`;
  const [choices, setChoices] = useState<{
    key: string;
    rows: Record<string, boolean>;
  }>(() => ({
    key: disclosureKey,
    rows: Object.fromEntries(timelineDisclosureByScopeKey.get(disclosureKey) ?? []),
  }));
  const rows =
    choices.key === disclosureKey
      ? choices.rows
      : Object.fromEntries(timelineDisclosureByScopeKey.get(disclosureKey) ?? []);
  const ordered = order === "newest" ? entries : entries.toReversed();
  const newestCommitAt = newestPullRequestCommitAt(detail.commits);
  const lastSeen = useTimelineLastSeen(detail.url);
  const isNew = (entry: (typeof ordered)[number]) =>
    lastSeen !== null && Date.parse(entry.at) > lastSeen;
  // The divider only means something with entries on both sides of it.
  const dividerIndex =
    lastSeen === null || !ordered.some(isNew) || ordered.every(isNew)
      ? -1
      : order === "newest"
        ? ordered.findIndex((entry) => !isNew(entry))
        : ordered.findIndex(isNew);
  const listRef = useRef<LegendListRef | null>(null);
  const stopHolding = useRef<(() => void) | null>(null);
  const restoringScroll = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- puts a remounted Timeline back at the scroll position it left, before paint
  useLayoutEffect(() => {
    const scroller = listRef.current?.getScrollableNode();
    const scrollTop = timelineScrollTopByScopeKey.get(viewKey) ?? 0;
    if (!scroller || scrollTop === 0) return;
    restoringScroll.current = true;
    stopHolding.current = holdScrollTop(scroller, scrollTop, () => {
      restoringScroll.current = false;
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- restores once per mount
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the hold observes DOM outside React and must end with the tab
  useEffect(() => () => stopHolding.current?.(), []);
  const openLink = useOpenLink(threadRef);
  const openOnHost: OpenOnHost = (url, event) => {
    void openLink(url, { event }).catch(console.error);
  };

  return (
    <LegendList<PullRequestRailEntry>
      ref={(list: LegendListRef | null) => {
        listRef.current = list;
        scrollerRef?.(list?.getScrollableNode() ?? null);
      }}
      data={ordered}
      extraData={{
        detail,
        environmentId,
        threadRef,
        newestCommitAt,
        dividerIndex,
        lastSeen,
        onAddToChat,
        defaultOpen,
        rows,
      }}
      keyExtractor={(entry) => `${entry.kind}:${entry.id}`}
      renderItem={({ item: entry, index }) => {
        const key = `${entry.kind}:${entry.id}`;
        return (
          <>
            {index === dividerIndex && lastSeen !== null ? (
              <div className="relative before:absolute before:inset-y-0 before:left-[11.5px] before:w-px before:bg-border">
                <NewSinceDivider lastSeen={lastSeen} />
              </div>
            ) : null}
            <div
              className={cn(
                "relative before:absolute before:left-[11.5px] before:w-px before:bg-border",
                index === 0 ? "before:top-2" : "before:top-0",
                index === ordered.length - 1
                  ? index === 0
                    ? "before:h-1"
                    : "before:h-3"
                  : "before:bottom-0",
              )}
            >
              <RailEntry
                entry={entry}
                detail={detail}
                environmentId={environmentId}
                threadRef={threadRef}
                newestCommitAt={newestCommitAt}
                onOpenCommit={onOpenCommit}
                onOpenCode={onOpenCode}
                onOpenHost={openOnHost}
                onAddToChat={onAddToChat}
                defaultOpen={defaultOpen}
                open={rows[key]}
                onOpenChange={(open) => {
                  const saved =
                    timelineDisclosureByScopeKey.get(disclosureKey) ?? new Map<string, boolean>();
                  timelineDisclosureByScopeKey.set(disclosureKey, saved.set(key, open));
                  setChoices((current) => ({
                    key: disclosureKey,
                    rows: {
                      ...(current.key === disclosureKey ? current.rows : Object.fromEntries(saved)),
                      [key]: open,
                    },
                  }));
                }}
              />
            </div>
          </>
        );
      }}
      estimatedItemSize={140}
      onScroll={(event) => {
        if (!restoringScroll.current) {
          timelineScrollTopByScopeKey.set(viewKey, event.nativeEvent.contentOffset.y);
        }
      }}
      tabIndex={-1}
      data-workspace-focus-default
      className="h-full px-4 outline-none"
      contentContainerClassName="relative min-w-0"
      ListHeaderComponent={<div className="h-0.75" />}
      ListFooterComponent={<div className="h-3" />}
    />
  );
}
