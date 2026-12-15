import type {
  PullRequestActor,
  PullRequestMergeability,
  PullRequestState,
} from "@t3tools/contracts";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { RelativeTime } from "~/components/RelativeTime";

import { MiddleTruncate } from "../ui/middle-truncate";
import {
  PullRequestActorAvatar,
  PullRequestConflictGlyph,
  PullRequestStateGlyph,
} from "./pullRequestPresentation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const PULL_REQUEST_ROW_CLASS =
  "group/pr-row flex w-full items-center gap-2 rounded-md py-1 pr-1 text-left";

export const PULL_REQUEST_PAGE_ROW_CLASS =
  "min-w-0 flex-1 cursor-pointer px-3 py-2.5 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

export const PULL_REQUEST_ROW_NUMBER_CLASS =
  "shrink-0 font-mono text-xs tabular-nums text-muted-foreground";

export function PullRequestRowGlyph({
  state,
  isDraft,
  mergeability,
  baseBranch,
  below,
  className,
}: {
  state: PullRequestState;
  isDraft: boolean;
  mergeability?: PullRequestMergeability | undefined;
  baseBranch?: string | undefined;
  below?: ReactNode;
  className?: string;
}) {
  return (
    <span className={cn("flex w-4 shrink-0 flex-col items-center gap-0.5", className)}>
      <span className="relative inline-flex">
        <PullRequestStateGlyph state={state} isDraft={isDraft} />
        {/* Offset the wrapper to keep the badge-sized tooltip trigger anchored. */}
        <span className="absolute -right-1 -bottom-1 inline-flex">
          <PullRequestConflictGlyph
            state={state}
            isDraft={isDraft}
            {...(mergeability === undefined ? {} : { mergeability })}
            {...(baseBranch === undefined ? {} : { baseBranch })}
            className="size-3 fill-background [stroke-width:2.5]"
          />
        </span>
      </span>
      {below ? <span className="inline-flex text-2xs">{below}</span> : null}
    </span>
  );
}

export function PullRequestRowLines({
  number,
  title,
  status,
  signals,
  meta,
  metaClassName,
  metaStatus,
  updatedAt,
  layout = "panel",
}: {
  number: ReactNode;
  title: string;
  status?: ReactNode;
  signals?: ReactNode;
  meta?: ReactNode;
  metaClassName?: string;
  /** Right of the second line, before the time: what the pull request is waiting on. */
  metaStatus?: ReactNode;
  updatedAt?: string | null | undefined;
  /** Page rows read title first with the number after it; narrow panels lead with the number. */
  layout?: "panel" | "page";
}) {
  const page = layout === "page";
  return (
    <span className="min-w-0 flex-1">
      <span
        className={cn(
          "flex min-w-0 items-center gap-1.5",
          // A narrow list gives the title its own line or two; the number and signals follow it.
          page &&
            "@max-md/issue-list:flex-wrap @max-md/issue-list:gap-y-1 @max-md/pr-list:flex-wrap @max-md/pr-list:gap-y-1",
        )}
      >
        {page ? null : number}
        <span
          className={cn(
            "min-w-0 truncate text-sm",
            page &&
              "@max-md/issue-list:w-full @max-md/issue-list:line-clamp-2 @max-md/issue-list:whitespace-normal @max-md/issue-list:wrap-anywhere @max-md/pr-list:w-full @max-md/pr-list:line-clamp-2 @max-md/pr-list:whitespace-normal @max-md/pr-list:wrap-anywhere",
          )}
          dir={textDirection(title)}
        >
          {title}
        </span>
        {page ? number : null}
        {signals ? (
          <span className="flex shrink-0 items-center gap-1 text-2xs">{signals}</span>
        ) : null}
        {status ? (
          <span className="ml-auto flex shrink-0 items-center gap-1.5 text-2xs">{status}</span>
        ) : null}
      </span>
      <span
        className={cn(
          "flex min-w-0 items-center gap-1.5 overflow-hidden text-2xs text-muted-foreground",
          metaStatus && "@max-md/pr-list:flex-wrap @max-md/pr-list:gap-y-1",
          metaClassName,
        )}
      >
        {meta}
        {metaStatus ? (
          <span className="ml-auto flex min-w-0 max-w-3/5 shrink-0 items-center gap-2 pl-2 @max-md/pr-list:ml-0 @max-md/pr-list:max-w-none @max-md/pr-list:basis-full @max-md/pr-list:justify-between @max-md/pr-list:pl-0">
            {metaStatus}
            {updatedAt ? (
              <span className="shrink-0 whitespace-nowrap tabular-nums">
                <RelativeTime timestamp={updatedAt} />
              </span>
            ) : null}
          </span>
        ) : updatedAt ? (
          <span className="ml-auto shrink-0 whitespace-nowrap tabular-nums">
            <RelativeTime timestamp={updatedAt} />
          </span>
        ) : null}
      </span>
    </span>
  );
}

export function WorkspaceTrackerRow({
  glyph,
  number,
  title,
  status,
  meta,
  metaStatus,
  updatedAt,
}: {
  glyph: ReactNode;
  number: ReactNode;
  title: string;
  status?: ReactNode;
  meta: ReactNode;
  metaStatus?: ReactNode;
  updatedAt: string;
}) {
  return (
    <span className="flex w-full min-w-0 items-center gap-2.5">
      <span className="flex min-w-16 shrink-0 items-center gap-2">
        {glyph}
        {number}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{title}</span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden text-2xs text-muted-foreground">
          {meta}
          {metaStatus ? (
            <span className="ms-auto flex shrink-0 items-center gap-2 font-medium text-foreground">
              {metaStatus}
            </span>
          ) : null}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-2 text-2xs">
        {status}
        <span className="min-w-9 text-end whitespace-nowrap text-muted-foreground tabular-nums">
          <RelativeTime timestamp={updatedAt} />
        </span>
      </span>
    </span>
  );
}

export function PullRequestRowAuthor({
  actor,
  className,
  labelClassName,
}: {
  actor: PullRequestActor | null;
  className?: string;
  labelClassName?: string;
}) {
  const login = actor?.login ?? "ghost";
  return (
    <SharedTooltipTrigger
      render={<span className={cn("inline-flex min-w-0 items-center gap-1", className)} />}
      label={actor?.name && actor.name !== login ? `${actor.name} (@${login})` : login}
    >
      <PullRequestActorAvatar actor={actor} className="size-3.5" />
      <span className={cn("truncate", labelClassName)}>{login}</span>
    </SharedTooltipTrigger>
  );
}

export function PullRequestRowBranches({ head, base }: { head: string; base: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1 font-mono">
      {/* Cap-aligned so the mono branches sit on the sans author's baseline. */}
      <MiddleTruncate value={head} variant="cap-aligned" />
      <span className="shrink-0 [text-box:trim-both_cap_alphabetic]">→</span>
      <MiddleTruncate value={base} variant="cap-aligned" className="max-w-[45%] shrink-0" />
    </span>
  );
}
