import { threadIssueKeyOf, type ScopedThreadRef, type ThreadIssueLink } from "@t3tools/contracts";
import { useGT, useLocale, plural, part } from "gt-react";
import { MessageSquareIcon } from "lucide-react";
import type { MouseEvent } from "react";

import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useQuietThreadShell, useServerConfigs } from "~/state/entities";
import { useLinkedIssueDetail } from "~/state/issues";
import { textDirection } from "~/textDirection";
import { setThreadDetailsExpanded, useThreadDetailsExpanded } from "~/threadDetailsExpandedStore";

import {
  IssueGlyph,
  issueStatePresentation,
  issueTrackerPresentation,
} from "../issue/issuePresentation";
import {
  PULL_REQUEST_ROW_CLASS,
  PULL_REQUEST_ROW_NUMBER_CLASS,
  PullRequestRowLines,
} from "../pullRequest/PullRequestListRow";
import {
  PullRequestActorAvatar,
  PullRequestActorLabel,
} from "../pullRequest/pullRequestPresentation";
import { ThreadPullRequestMiniListItem } from "../ThreadStatusIndicators";
import { ThreadDetailsControl, ThreadDetailsMoreButton } from "./ThreadDetailsControl";
import { preloadIssueDetailPanel } from "./rightPanelSurfacePreload";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/**
 * How a linked issue row is drawn: thread details' two-line row, the linked items panel's
 * pull request row, or the sidebar hover list's one line.
 */
export type LinkedIssueRowVariant = "compact" | "panel" | "mini";

function LinkedIssueRow({
  link,
  threadRef,
  variant,
  mountScope,
  openWith,
}: {
  link: ThreadIssueLink;
  threadRef: ScopedThreadRef;
  variant: LinkedIssueRowVariant;
  mountScope: "thread-details" | "linked-items" | "sidebar-tooltip";
  openWith: ((open: () => void) => void) | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const configs = useServerConfigs();
  const detail = useLinkedIssueDetail(threadRef.environmentId, link, mountScope);
  const trackerPresentation = issueTrackerPresentation(link.tracker);
  const state = detail === null ? null : issueStatePresentation(detail.state);
  const Icon = state?.Icon ?? IssueGlyph.issue;
  const title = detail?.title ?? link.title;
  const anchorProps = {
    href: link.url,
    target: "_blank",
    rel: "noopener noreferrer",
    "aria-label": gt`Issue ${{ key: link.displayKey }}: ${{ title }}`,
    onPointerEnter: preloadIssueDetailPanel,
    onFocus: preloadIssueDetailPanel,
    onClick: (event: MouseEvent<HTMLElement>) => {
      event.stopPropagation();
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (configs.get(threadRef.environmentId)?.environment.capabilities.issues !== true) return;
      event.preventDefault();
      const open = () => useRightPanelStore.getState().openIssue(threadRef, link);
      if (openWith) openWith(open);
      else open();
    },
  };
  const glyph = (
    <Icon
      aria-hidden={state === null ? true : undefined}
      role={state === null ? undefined : "img"}
      aria-label={state?.label}
      className={cn("size-4 shrink-0", state?.toneClassName ?? "text-muted-foreground")}
    />
  );
  const comments =
    detail !== null && detail.commentCount > 0 ? (
      <span
        role="img"
        aria-label={gt`${plural(
          { count: detail.commentCount },
          {
            one: part`${{ count: detail.commentCount }} comment`,
            other: part`${{ count: detail.commentCount }} comments`,
          },
        )}`}
        className="inline-flex shrink-0 items-center gap-0.5 tabular-nums"
      >
        <MessageSquareIcon aria-hidden className="size-3" />
        <span aria-hidden>{detail.commentCount}</span>
      </span>
    ) : null;
  const assignedActors = detail?.assignees ?? [];
  const [firstAssignee] = assignedActors;
  const assigneeLabel = firstAssignee
    ? gt`Assignees: ${{
        names: new Intl.ListFormat(locale).format(
          assignedActors.map((assignee) => assignee.name || assignee.login),
        ),
      }}`
    : undefined;
  const assignees = firstAssignee ? (
    <SharedTooltipTrigger
      render={
        <span role="img" aria-label={assigneeLabel} className="flex shrink-0 items-center gap-1" />
      }
      label={assigneeLabel}
      disabled={mountScope === "sidebar-tooltip"}
    >
      <span className="flex items-center -space-x-1">
        {assignedActors.slice(0, 3).map((assignee) => (
          <PullRequestActorAvatar
            key={assignee.login}
            actor={assignee}
            className="ring-1 ring-background"
          />
        ))}
      </span>
      {assignedActors.length > 3 ? <span aria-hidden>+{assignedActors.length - 3}</span> : null}
    </SharedTooltipTrigger>
  ) : null;
  const status =
    assignees || comments ? (
      <>
        {assignees}
        {comments}
      </>
    ) : null;
  const trackerIcon = (
    <trackerPresentation.Icon
      role="img"
      aria-label={trackerPresentation.providerName}
      className="size-3 shrink-0"
    />
  );
  const rowLines = (
    <PullRequestRowLines
      number={<span className={PULL_REQUEST_ROW_NUMBER_CLASS}>{link.displayKey}</span>}
      title={title}
      status={status}
      meta={
        <>
          {detail?.author ? <PullRequestActorLabel actor={detail.author} tooltip={false} /> : null}
          {trackerIcon}
          <span className="truncate">{link.scope}</span>
        </>
      }
      updatedAt={detail?.updatedAt ?? link.linkedAt}
    />
  );
  const lines = (
    <>
      {glyph}
      {rowLines}
    </>
  );
  if (variant === "mini") {
    return (
      <ThreadPullRequestMiniListItem
        keyLabel={link.displayKey}
        url={link.url}
        title={title}
        presentation={state ?? { Icon: IssueGlyph.issue, toneClassName: "" }}
        ariaLabel={anchorProps["aria-label"]}
        onOpenPullRequest={(event) => anchorProps.onClick(event)}
      />
    );
  }
  return variant === "compact" ? (
    <div className="flex min-h-9 min-w-0 items-center gap-2.5 ps-2.5 pe-1">
      {glyph}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <SharedTooltipTrigger
          render={<ThreadDetailsControl part="heading" render={<a {...anchorProps} />} />}
          label={<div className="flex min-w-0 items-center gap-2">{lines}</div>}
          align="start"
          variant="popover"
          className="w-80 max-w-[calc(100vw-2rem)] text-left whitespace-normal"
        >
          <span dir={textDirection(title)} className="truncate text-meta text-foreground">
            {title}
          </span>
        </SharedTooltipTrigger>
        <div className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
          <span aria-hidden className="shrink-0 tabular-nums">
            {link.displayKey}
          </span>
          {trackerIcon}
          {status}
        </div>
      </div>
    </div>
  ) : (
    // The linked items panel's pull request row: content on the panel's 16px lines.
    <div className={cn(PULL_REQUEST_ROW_CLASS, "relative ps-2.5 pr-2.5 hover:surface-ghost-hover")}>
      <a {...anchorProps} className="flex min-w-0 flex-1">
        <span className="flex min-w-0 flex-1 items-center gap-2">
          {glyph}
          {rowLines}
        </span>
      </a>
    </div>
  );
}

export function ThreadDetailsIssueRows({
  links,
  threadRef,
  variant = "compact",
  mountScope = "thread-details",
  openWith,
}: {
  links: ReadonlyArray<ThreadIssueLink>;
  threadRef: ScopedThreadRef;
  variant?: LinkedIssueRowVariant;
  mountScope?: "thread-details" | "linked-items" | "sidebar-tooltip";
  /** Runs the open itself, for a caller that must show the thread first. */
  openWith?: (open: () => void) => void;
}) {
  const expanded = useThreadDetailsExpanded(variant === "compact" ? threadRef : null, "issues");
  const row = (link: ThreadIssueLink) => (
    <LinkedIssueRow
      key={threadIssueKeyOf(link)}
      link={link}
      threadRef={threadRef}
      variant={variant}
      mountScope={mountScope}
      openWith={openWith}
    />
  );
  if (variant === "mini") return <ul className="flex flex-col gap-1">{links.map(row)}</ul>;
  const [first, ...rest] = links;
  if (first === undefined || variant !== "compact" || rest.length === 0)
    return <>{links.map(row)}</>;
  return (
    <>
      {row(first)}
      {expanded ? (
        <div data-thread-details-issue-list className="flex flex-col">
          {rest.map(row)}
        </div>
      ) : null}
      <ThreadDetailsMoreButton
        expanded={expanded}
        remaining={rest.length}
        onToggle={() => setThreadDetailsExpanded(threadRef, "issues", !expanded)}
      />
    </>
  );
}

export function ThreadDetailsThreadIssueRows({ threadRef }: { threadRef: ScopedThreadRef }) {
  const links = useQuietThreadShell(threadRef)?.issues ?? [];
  return <ThreadDetailsIssueRows links={links} threadRef={threadRef} />;
}
