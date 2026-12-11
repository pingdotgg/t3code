import { markdownProseDirection } from "~/textDirection";
import type { PullRequestActor, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages, plural, part } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  LayersIcon,
  MessageSquareIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { RelativeTime } from "~/components/RelativeTime";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { LRUCache } from "~/lib/lruCache";
import { formatFullTimestamp } from "~/timestampFormat";

import { InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  splitPullRequestThreadPath,
  type PullRequestReviewOutcome,
} from "./pullRequestDetail.logic";
import {
  PullRequestActorLabel,
  PullRequestReviewOutcomeIcon,
  pullRequestReviewOutcomeLabel,
  pullRequestReviewOutcomeVerb,
} from "./pullRequestPresentation";

export function PullRequestCommentTime({
  createdAt,
  url,
  threadRef = null,
}: {
  createdAt: string;
  url: string | null;
  threadRef?: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const openLink = useOpenLink(threadRef);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          url ? (
            <InlineButton
              tone="muted"
              className="whitespace-nowrap tabular-nums"
              render={<a href={url} target="_blank" rel="noopener noreferrer" />}
              onClick={(event) => {
                event.preventDefault();
                void openLink(url, { event }).catch(console.error);
              }}
            />
          ) : (
            <span className="whitespace-nowrap tabular-nums text-muted-foreground" />
          )
        }
      >
        <time dateTime={createdAt} className="whitespace-nowrap tabular-nums">
          <RelativeTime timestamp={createdAt} />
        </time>
      </TooltipTrigger>
      <TooltipPopup>
        <span className="flex flex-col gap-0.5">
          <span>{formatFullTimestamp(createdAt, timestampFormat)}</span>
          {url ? <span>{gt`Open comment on host`}</span> : null}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}

const ALIGNED_TIME_COLUMN_CLASS = "flex w-12 shrink-0 justify-end whitespace-nowrap tabular-nums";

function trailingActionSlotClass(actionSlotCount: 0 | 1 | 2): string {
  return cn(
    "flex shrink-0 items-center justify-end",
    actionSlotCount === 2 ? "w-14 sm:w-12" : "w-7 sm:w-6",
  );
}

/**
 * A run of resolved or automatic entries collapsed into one quiet row; opens in place to the
 * individual entries and opens immediately (without animation) when revealed by a link target.
 */
// Right-panel tabs unmount when switched away, so an opened section, fold or card outlives the
// component. The Summary's sections keep their open state here too: one store for all of them.
export const openSummaryParts = new LRUCache<boolean>(256, 64 * 1024);

export function PullRequestConversationFold({
  label,
  authors,
  revealCount = 0,
  openKey,
  children,
}: {
  label: string;
  authors: ReadonlyArray<string>;
  revealCount?: number;
  openKey?: string | undefined;
  children: ReactNode;
}) {
  const [open, setOpenState] = useState<boolean | "revealed">(() =>
    revealCount > 0 ? "revealed" : openKey ? (openSummaryParts.get(openKey) ?? false) : false,
  );
  const setOpen = (next: boolean | "revealed") => {
    if (openKey) openSummaryParts.set(openKey, next !== false, 8 + openKey.length * 2);
    setOpenState(next);
  };
  const [seenRevealCount, setSeenRevealCount] = useState(revealCount);
  if (revealCount !== seenRevealCount) {
    setSeenRevealCount(revealCount);
    if (revealCount > 0) setOpen("revealed");
  }
  const authorSummary =
    authors.length <= 3
      ? authors.join(", ")
      : `${authors.slice(0, 2).join(", ")} +${authors.length - 2}`;
  const fullLabel = authorSummary ? `${label}, ${authorSummary}` : label;
  return (
    <div data-pr-conversation-fold>
      <Collapsible open={open !== false} onOpenChange={(next) => setOpen(next)}>
        <CollapsibleTrigger
          variant="muted"
          aria-label={fullLabel}
          className="min-h-7 w-full min-w-0 justify-between gap-2 px-3 text-left"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <LayersIcon aria-hidden className="size-3.5 shrink-0 text-dim-foreground" />
            <span className="shrink-0">{label}</span>
            {authorSummary ? (
              <span className="min-w-0 flex-1 truncate text-dim-foreground">{authorSummary}</span>
            ) : null}
          </span>
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-dim-foreground transition-transform",
              open !== false && "rotate-90",
            )}
          />
        </CollapsibleTrigger>
        <CollapsiblePanel animate={open !== "revealed"}>
          {open !== false ? (
            <div className="mt-1 ml-0.5 space-y-1 border-l border-divider pl-0.5 @[400px]:ml-1 @[400px]:pl-1">
              {children}
            </div>
          ) : null}
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

/**
 * A review as one event line: who, what they decided, when. Any text the review carries stays
 * a quiet peek on the line and opens in place.
 */
export function PullRequestReviewEntry({
  actor,
  profileUrl,
  createdAt,
  url,
  threadRef = null,
  outcome,
  stateLabel,
  preview,
  icon,
  action,
  children,
  defaultOpen = false,
  hideNarrowPreview = false,
  actionSlotCount,
  panelVariant = "body",
}: {
  defaultOpen?: boolean;
  hideNarrowPreview?: boolean;
  actionSlotCount?: 0 | 1 | 2 | undefined;
  panelVariant?: "body" | "card";
  actor: PullRequestActor | null;
  profileUrl: string | null;
  createdAt: string;
  url: string | null;
  threadRef?: ScopedThreadRef | null;
  outcome: PullRequestReviewOutcome | null;
  /** The host's own word for a review that is neither an approval nor a change request. */
  stateLabel: ReactNode;
  preview: string | null;
  /** In place of the comment glyph, for an event line such as an issue's "closed this". */
  icon?: ReactNode;
  action?: ReactNode;
  /** What opens under the line: the review's text, its reactions. Null leaves nothing to open. */
  children: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [open, setOpen] = useState(defaultOpen);
  const expandable = children !== null && children !== false;
  const aligned = actionSlotCount !== undefined;
  const verbNode =
    aligned && outcome === "dismissed" ? (
      <>
        <span className="hidden @[400px]:inline">
          {pullRequestReviewOutcomeVerb(outcome, messages)}
        </span>
        <span className="@[400px]:hidden">
          {pullRequestReviewOutcomeLabel(outcome, messages).toLowerCase()}
        </span>
      </>
    ) : outcome ? (
      pullRequestReviewOutcomeVerb(outcome, messages)
    ) : (
      stateLabel
    );
  const verdict = (
    <span
      className={cn(
        "inline-flex items-center gap-1",
        aligned ? "shrink-0 whitespace-nowrap" : "min-w-0",
      )}
    >
      {outcome ? (
        <PullRequestReviewOutcomeIcon outcome={outcome} />
      ) : (
        (icon ?? (
          <MessageSquareIcon aria-hidden className="size-3.5 shrink-0 text-dim-foreground" />
        ))
      )}
      <span className={aligned ? "whitespace-nowrap" : "truncate"}>{verbNode}</span>
    </span>
  );
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      {aligned ? (
        <div className="flex min-h-7 min-w-0 items-center gap-0.5 px-1 text-meta text-muted-foreground @[400px]:px-1.5 @[520px]:gap-1">
          <PullRequestActorLabel
            actor={actor}
            profileUrl={profileUrl}
            threadRef={threadRef}
            className="min-w-4 shrink @[520px]:max-w-[42%]"
          />
          {expandable ? (
            <CollapsibleTrigger
              variant="muted"
              aria-label={open ? gt`Hide review text` : gt`Show review text`}
              className="flex-auto shrink-0 gap-1 px-0.5 text-left @[400px]:px-1 @[520px]:min-w-0 @[520px]:flex-1"
            >
              {verdict}
              <span
                dir={preview ? markdownProseDirection(preview) : undefined}
                className="hidden min-w-0 flex-1 truncate text-start @[520px]:block"
              >
                {open ? null : preview}
              </span>
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "ml-auto size-3.5 shrink-0 transition-transform",
                  open && "rotate-180",
                )}
              />
            </CollapsibleTrigger>
          ) : (
            <span className="flex flex-auto shrink-0 items-center gap-1 px-0.5 @[400px]:px-1 @[520px]:min-w-0 @[520px]:flex-1">
              {verdict}
            </span>
          )}
          {actionSlotCount > 0 ? (
            <span className={trailingActionSlotClass(actionSlotCount)}>{action}</span>
          ) : null}
          <span className={ALIGNED_TIME_COLUMN_CLASS}>
            <PullRequestCommentTime createdAt={createdAt} url={url} threadRef={threadRef} />
          </span>
        </div>
      ) : (
        <div className="flex min-h-7 min-w-0 items-center gap-2 px-3 text-meta text-muted-foreground">
          <PullRequestActorLabel
            actor={actor}
            profileUrl={profileUrl}
            threadRef={threadRef}
            className="max-w-[55%] shrink-0"
          />
          {verdict}
          {expandable ? (
            <CollapsibleTrigger
              variant="muted"
              aria-label={open ? gt`Hide review text` : gt`Show review text`}
              className="min-w-0 flex-1 shrink gap-1 text-left"
            >
              <span
                dir={preview ? markdownProseDirection(preview) : undefined}
                className={cn(
                  "min-w-0 flex-1 truncate text-start",
                  hideNarrowPreview && "hidden @[520px]:block",
                )}
              >
                {open ? null : preview}
              </span>
              <ChevronDownIcon
                aria-hidden
                className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-180")}
              />
            </CollapsibleTrigger>
          ) : (
            <span className="flex-1" />
          )}
          {action}
          <span className="shrink-0 whitespace-nowrap">
            <PullRequestCommentTime createdAt={createdAt} url={url} threadRef={threadRef} />
          </span>
        </div>
      )}
      {expandable ? (
        <CollapsiblePanel animate={!defaultOpen}>
          {open ? (
            <div className={panelVariant === "card" ? "pt-2" : "pt-1 pr-3 pb-1 pl-8.5"}>
              {children}
            </div>
          ) : null}
        </CollapsiblePanel>
      ) : null}
    </Collapsible>
  );
}

/** A finished thread folded to one quiet line; it opens into the full conversation. */
export function PullRequestResolvedThreadRow({
  path,
  line,
  outdated,
  dismissed,
  commentCount,
  createdAt,
  url = null,
  threadRef = null,
  actionSlotCount,
  action,
  children,
  defaultOpen = false,
  openKey,
}: {
  defaultOpen?: boolean;
  openKey?: string | undefined;
  path: string | null;
  line: number | null | undefined;
  outdated: boolean;
  /** The thread is still open on the host, but the review that started it was dismissed. */
  dismissed: boolean;
  commentCount: number;
  createdAt?: string | undefined;
  url?: string | null | undefined;
  threadRef?: ScopedThreadRef | null | undefined;
  actionSlotCount?: 0 | 1 | 2 | undefined;
  action?: ReactNode;
  children: ReactNode;
}) {
  const gt = useGT();
  const [open, setOpenState] = useState(
    () => defaultOpen || (openKey ? (openSummaryParts.get(openKey) ?? false) : false),
  );
  const setOpen = (next: boolean) => {
    if (openKey) openSummaryParts.set(openKey, next, 8 + openKey.length * 2);
    setOpenState(next);
  };
  const label =
    path === null
      ? gt({ context: "pull request conversation, not tied to a file" })`Overview`
      : `${path}${line ? `:${line}` : ""}`;
  const split = path === null ? null : splitPullRequestThreadPath(path, line);
  const comments = gt`${plural(
    { count: commentCount },
    {
      one: part`${{ count: commentCount }} comment`,
      other: part`${{ count: commentCount }} comments`,
    },
  )}`;
  const aligned = actionSlotCount !== undefined;
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div
        className={cn(
          "flex min-h-7 min-w-0 items-center text-meta text-muted-foreground",
          aligned ? "gap-0.5 pr-1 pl-0 @[400px]:pr-1.5 @[400px]:pl-0.5 @[520px]:gap-1" : "pr-3",
        )}
      >
        <CollapsibleTrigger
          variant="muted"
          aria-label={
            dismissed
              ? gt`Dismissed thread on ${{ location: label }}, ${{ comments }}`
              : gt`Resolved thread on ${{ location: label }}, ${{ comments }}`
          }
          className={cn(
            "min-w-0 flex-1 shrink text-left",
            aligned ? "gap-1.5 pr-0.5 pl-1 @[400px]:pr-1" : "gap-2 px-3",
          )}
        >
          {dismissed || (outdated && !path) ? (
            <CircleDashedIcon
              aria-hidden
              className={cn("shrink-0 text-dim-foreground", aligned ? "size-4" : "size-3.5")}
            />
          ) : (
            <CircleCheckIcon
              aria-hidden
              className={cn("shrink-0 text-success-foreground", aligned ? "size-4" : "size-3.5")}
            />
          )}
          {split === null ? (
            <span className="min-w-0 flex-1 truncate">{label}</span>
          ) : (
            <SharedTooltipTrigger
              render={
                <span className="flex min-w-0 flex-1 items-baseline overflow-hidden font-mono" />
              }
              label={label}
              variant="code"
            >
              {split.dir ? (
                <span
                  dir="rtl"
                  className="hidden min-w-0 max-w-fit flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-left text-muted-foreground @[380px]:inline"
                >
                  <bdi>{split.dir}</bdi>
                </span>
              ) : null}
              <span className="inline-flex min-w-0 max-w-full shrink items-baseline text-foreground">
                <span className="min-w-0 shrink truncate">{split.fileHead}</span>
                {split.fileTail ? (
                  <span className="shrink-0 whitespace-nowrap">{split.fileTail}</span>
                ) : null}
                {split.lineSuffix ? (
                  <span className="shrink-0 whitespace-nowrap">{split.lineSuffix}</span>
                ) : null}
              </span>
            </SharedTooltipTrigger>
          )}
          {outdated ? (
            <span className="hidden shrink-0 @[480px]:inline">
              <T context="review thread state">Outdated</T>
            </span>
          ) : null}
          <span className="hidden shrink-0 tabular-nums @[480px]:inline">{comments}</span>
          <span className="hidden shrink-0 items-center gap-0.5 tabular-nums @[380px]:inline-flex @[480px]:hidden">
            <MessageSquareIcon aria-hidden className="size-3 text-dim-foreground" />
            {commentCount}
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-180")}
          />
        </CollapsibleTrigger>
        {aligned && actionSlotCount > 0 ? (
          <span className={trailingActionSlotClass(actionSlotCount)}>{action}</span>
        ) : !aligned ? (
          action
        ) : null}
        {aligned ? (
          <span className={ALIGNED_TIME_COLUMN_CLASS}>
            {createdAt ? (
              <PullRequestCommentTime createdAt={createdAt} url={url} threadRef={threadRef} />
            ) : null}
          </span>
        ) : null}
      </div>
      <CollapsiblePanel animate={!defaultOpen}>
        {open ? <div className="pt-2">{children}</div> : null}
      </CollapsiblePanel>
    </Collapsible>
  );
}
