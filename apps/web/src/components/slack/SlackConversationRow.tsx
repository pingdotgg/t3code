import type { EnvironmentId, SlackConversationSummary, SlackRow } from "@t3tools/contracts";
import { useGT, plural, part } from "gt-react";
import { MessageSquareIcon, XIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SlackConversationActions } from "./SlackConversationActions";
import { slackPersonInitials, slackTsToIso } from "./slackPresentation.logic";

interface SlackConversationRowProps {
  readonly environmentId: EnvironmentId;
  readonly row: SlackRow;
  readonly selected?: boolean;
  /** Never called for a row that is not readable. */
  readonly onOpen: (row: SlackRow) => void;
  /** Absent: the row offers no Dismiss. */
  readonly onDismiss?: ((row: SlackRow) => void) | undefined;
}

type Gt = ReturnType<typeof useGT>;

function where(gt: Gt, conversation: SlackConversationSummary): string {
  switch (conversation.kind) {
    case "channel":
    case "private-channel":
      return `#${conversation.name ?? conversation.id}`;
    case "dm":
      return gt`Direct message`;
    case "group-dm":
      return conversation.name ?? gt`Group message`;
  }
}

function reasonLabel(gt: Gt, row: SlackRow): string | null {
  switch (row.reason) {
    case "mention":
      return gt`Mentioned you`;
    case "dm":
      return row.conversation.kind === "group-dm" ? gt`Group message` : gt`Direct message`;
    case "thread":
      return gt`Replied in your thread`;
    case undefined:
      return null;
  }
}

function metaParts(
  gt: Gt,
  row: SlackRow,
): ReadonlyArray<{ readonly key: string; readonly node: ReactNode }> {
  const parts: Array<{ readonly key: string; readonly node: ReactNode }> = [];
  const reason = reasonLabel(gt, row);
  if (reason !== null) parts.push({ key: "reason", node: reason });
  if (row.unreadCount !== null && row.unreadCount > 0) {
    parts.push({
      key: "unread",
      node: gt`${plural({ count: row.unreadCount }, { one: part`${{ count: row.unreadCount }} new message`, other: part`${{ count: row.unreadCount }} new messages` })}`,
    });
  }
  if (row.replyCount !== undefined && row.replyCount > 0) {
    parts.push({
      key: "replies",
      node: (
        <span className="inline-flex items-center gap-0.5">
          <MessageSquareIcon aria-hidden className="size-3" />
          {gt`${plural({ count: row.replyCount }, { one: part`${{ count: row.replyCount }} reply`, other: part`${{ count: row.replyCount }} replies` })}`}
        </span>
      ),
    });
  }
  return parts;
}

function SlackConversationRowImpl({
  environmentId,
  row,
  selected = false,
  onOpen,
  onDismiss,
}: SlackConversationRowProps) {
  const gt = useGT();
  const authorName = row.author?.name ?? null;
  const meta = metaParts(gt, row);
  const body = (
    <>
      {row.unread ? (
        <>
          <span aria-hidden className="absolute top-4.25 left-1 size-1.5 rounded-full bg-info" />
          <span className="sr-only">{`${gt`Unread`}, `}</span>
        </>
      ) : null}
      <span
        aria-hidden
        className="mt-px flex size-6 shrink-0 select-none items-center justify-center rounded-full bg-muted text-3xs font-medium text-muted-foreground"
      >
        {slackPersonInitials(authorName)}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "min-w-0 truncate text-sm",
              row.unread ? "font-medium text-foreground" : "text-foreground/80",
            )}
          >
            {authorName ?? gt`Unknown person`}
          </span>
          <span aria-hidden className="text-muted-foreground/60">
            ·
          </span>
          <span className="min-w-0 shrink truncate text-xs text-muted-foreground">
            {where(gt, row.conversation)}
          </span>
          <span className="ms-auto shrink-0 ps-2 text-2xs tabular-nums text-muted-foreground">
            <RelativeTime timestamp={slackTsToIso(row.ts)} />
          </span>
        </span>
        {row.readable ? (
          <span
            className={cn(
              "block truncate text-sm",
              row.unread ? "text-foreground/80" : "text-foreground/70",
            )}
          >
            {row.preview}
          </span>
        ) : (
          <span className="block truncate text-sm text-muted-foreground">
            {gt`Can't show this here`}
          </span>
        )}
        {meta.length > 0 ? (
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-2xs text-muted-foreground">
            {meta.map((part, index) => (
              <span key={part.key} className="inline-flex items-center gap-1.5">
                {index > 0 ? (
                  <span aria-hidden className="text-muted-foreground/60">
                    ·
                  </span>
                ) : null}
                {part.node}
              </span>
            ))}
          </span>
        ) : null}
      </span>
    </>
  );
  const mainClassName = "relative flex w-full min-w-0 items-start gap-2.5 px-3 py-2.5 text-left";

  return (
    <div
      role="listitem"
      data-slack-row-key={row.key}
      className={cn(
        "group/slack-row relative flex items-center rounded-md [content-visibility:auto] [contain-intrinsic-block-size:78px]",
        selected ? "bg-accent" : "hover:bg-accent/60 has-[:focus-visible]:bg-accent/60",
      )}
    >
      {row.readable ? (
        <button
          type="button"
          aria-current={selected ? "true" : undefined}
          onClick={() => onOpen(row)}
          className={cn(
            mainClassName,
            "cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          )}
        >
          {body}
        </button>
      ) : (
        <div className={mainClassName}>{body}</div>
      )}
      <span className="pointer-events-none absolute top-2 right-1 flex items-center gap-0.5 rounded-md bg-background ps-5 opacity-0 [mask-image:linear-gradient(to_right,transparent,black_1rem)] group-has-[:focus-visible]/slack-row:pointer-events-auto group-has-[:focus-visible]/slack-row:opacity-100 group-hover/slack-row:pointer-events-auto group-hover/slack-row:opacity-100">
        <span
          aria-hidden
          className={cn("absolute inset-0", selected ? "bg-accent" : "bg-accent/60")}
        />
        <SlackConversationActions
          environmentId={environmentId}
          conversation={row.ref}
          summary={row.conversation}
          permalink={row.permalink === "" ? null : row.permalink}
          readable={row.readable}
          placement="row"
        />
        {onDismiss !== undefined && row.readable ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Dismiss`}
                  onClick={() => onDismiss(row)}
                />
              }
            >
              <XIcon aria-hidden className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>{gt`Dismiss`}</TooltipPopup>
          </Tooltip>
        ) : null}
      </span>
    </div>
  );
}

export const SlackConversationRow = memo(SlackConversationRowImpl);
