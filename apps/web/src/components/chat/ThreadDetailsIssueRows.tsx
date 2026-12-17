import { useAtomValue } from "@effect/atom-react";
import { threadIssueKeyOf, type ScopedThreadRef, type ThreadIssueLink } from "@t3tools/contracts";
import { useGT, useLocale, plural, part } from "gt-react";
import { Link2OffIcon, MessageSquareIcon, MoreHorizontalIcon } from "lucide-react";
import { useState, memo, type MouseEvent } from "react";

import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useThreadIssueLinks } from "~/state/entities";
import { useLinkedIssueDetail } from "~/state/issues";
import { environmentPresentations } from "~/state/presentation";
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
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { ThreadDetailsControl, ThreadDetailsMoreButton } from "./ThreadDetailsControl";
import { preloadIssueDetailPanel } from "./rightPanelSurfacePreload";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function LinkedIssueRow({
  link,
  threadRef,
  compact,
  mountScope,
  onOpen,
  onUnlink,
}: {
  link: ThreadIssueLink;
  threadRef: ScopedThreadRef;
  compact: boolean;
  mountScope: "thread-details" | "linked-items" | "sidebar-tooltip";
  onOpen: (() => void) | undefined;
  onUnlink: ((link: ThreadIssueLink) => void) | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const offersIssues = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) => configs.get(threadRef.environmentId)?.environment.capabilities.issues === true,
  );
  const detail = useLinkedIssueDetail(threadRef.environmentId, link, mountScope);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPoint, setMenuPoint] = useState<DOMRect | null>(null);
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
      if (!offersIssues) return;
      event.preventDefault();
      useRightPanelStore.getState().openIssue(threadRef, link);
      onOpen?.();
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
  const lines = (
    <>
      {glyph}
      <PullRequestRowLines
        number={<span className={PULL_REQUEST_ROW_NUMBER_CLASS}>{link.displayKey}</span>}
        title={title}
        status={status}
        meta={
          <>
            {detail?.author ? (
              <PullRequestActorLabel actor={detail.author} tooltip={false} />
            ) : null}
            {trackerIcon}
            <span className="truncate">{link.scope}</span>
          </>
        }
        updatedAt={detail?.updatedAt ?? link.linkedAt}
      />
    </>
  );
  return compact ? (
    <div className="pb-1.5">
      <SharedTooltipTrigger
        render={<ThreadDetailsControl part="title" render={<a {...anchorProps} />} />}
        label={
          <>
            <div className="flex min-w-0 items-center gap-2">{lines}</div>
          </>
        }
        align="start"
        variant="glass"
        className="w-80 max-w-[calc(100vw-2rem)]"
      >
        {glyph}
        <span
          className="min-w-0 flex-1 line-clamp-2 whitespace-normal text-start leading-4.5"
          dir={textDirection(title)}
        >
          {title}
        </span>
      </SharedTooltipTrigger>
      <div className="flex h-5 min-w-0 items-center gap-1.5 ps-9 pe-2.5 text-xs text-muted-foreground">
        <span aria-hidden className="shrink-0 tabular-nums">
          {link.displayKey}
        </span>
        {trackerIcon}
        {status}
      </div>
    </div>
  ) : (
    <div
      className={cn(PULL_REQUEST_ROW_CLASS, "px-2 hover:bg-accent/60")}
      onContextMenu={
        onUnlink === undefined
          ? undefined
          : (event) => {
              event.preventDefault();
              event.stopPropagation();
              setMenuPoint(new DOMRect(event.clientX, event.clientY));
              setMenuOpen(true);
            }
      }
    >
      <a
        {...anchorProps}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        {lines}
      </a>
      {onUnlink === undefined ? null : (
        <Menu
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (!open) setMenuPoint(null);
          }}
        >
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Actions for ${{ title: link.displayKey }}`}
              >
                <MoreHorizontalIcon aria-hidden />
              </Button>
            }
          />
          <MenuPopup
            anchor={menuPoint === null ? undefined : { getBoundingClientRect: () => menuPoint }}
            align={menuPoint === null ? "end" : "start"}
            sideOffset={menuPoint === null ? 4 : 0}
          >
            <MenuItem onClick={() => onUnlink(link)}>
              <Link2OffIcon aria-hidden />
              {gt`Unlink from thread`}
            </MenuItem>
          </MenuPopup>
        </Menu>
      )}
    </div>
  );
}

export function ThreadDetailsIssueRows({
  links,
  threadRef,
  compact = true,
  mountScope = "thread-details",
  onOpen,
  onUnlink,
}: {
  links: ReadonlyArray<ThreadIssueLink>;
  threadRef: ScopedThreadRef;
  compact?: boolean;
  mountScope?: "thread-details" | "linked-items" | "sidebar-tooltip";
  onOpen?: () => void;
  onUnlink?: ((link: ThreadIssueLink) => void) | undefined;
}) {
  const expanded = useThreadDetailsExpanded(compact ? threadRef : null, "issues");
  const row = (link: ThreadIssueLink) => (
    <LinkedIssueRow
      // Legacy threads can hold one issue under two key spellings until it is unlinked.
      key={`${threadIssueKeyOf(link)}\u0000${link.key}`}
      link={link}
      threadRef={threadRef}
      compact={compact}
      mountScope={mountScope}
      onOpen={onOpen}
      onUnlink={onUnlink}
    />
  );
  const [first, ...rest] = links;
  if (first === undefined || !compact || rest.length === 0) return <>{links.map(row)}</>;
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

// Panel parents re-render on every shell and config change; only the issue links matter here.
export const ThreadDetailsThreadIssueRows = memo(
  function ThreadDetailsThreadIssueRows({ threadRef }: { threadRef: ScopedThreadRef }) {
    const links = useThreadIssueLinks(threadRef);
    return <ThreadDetailsIssueRows links={links} threadRef={threadRef} />;
  },
  (previous, next) =>
    previous.threadRef.environmentId === next.threadRef.environmentId &&
    previous.threadRef.threadId === next.threadRef.threadId,
);
