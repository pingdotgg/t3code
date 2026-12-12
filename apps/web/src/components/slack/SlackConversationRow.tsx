import type { EnvironmentId, SlackRow } from "@t3tools/contracts";
import { useGT, part, plural } from "gt-react";
import { HashIcon, XIcon } from "lucide-react";
import { memo } from "react";

import { PersonAvatar } from "~/components/people/PersonAvatar";
import { RelativeTime } from "~/components/RelativeTime";
import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SlackConversationActions } from "./SlackConversationActions";
import {
  slackRowFaces,
  slackRowPreviewSender,
  slackRowTitle,
  slackTsToIso,
  type SlackRowFace,
} from "./slackPresentation.logic";

interface SlackConversationRowProps {
  readonly environmentId: EnvironmentId;
  readonly row: SlackRow;
  readonly selected?: boolean;
  /** The signed-in Slack user; their own latest message previews as "You:". */
  readonly viewerId?: string | undefined;
  /** Never called for a row that is not readable. */
  readonly onOpen: (row: SlackRow) => void;
  /** Absent: the row offers no Dismiss. */
  readonly onDismiss?: ((row: SlackRow) => void) | undefined;
}

type Gt = ReturnType<typeof useGT>;

function RowFaces({ faces }: { readonly faces: ReadonlyArray<SlackRowFace> | null }) {
  if (faces === null) {
    return (
      <span
        aria-hidden
        className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
      >
        <HashIcon className="size-3.5" />
      </span>
    );
  }
  const [first, second] = faces;
  if (first === undefined) return null;
  if (second === undefined) {
    return <PersonAvatar name={first.name} imageUrl={first.imageUrl} size="md" />;
  }
  return (
    <span aria-hidden className="relative size-6 shrink-0">
      <PersonAvatar
        name={first.name}
        imageUrl={first.imageUrl}
        size="xs"
        className="absolute top-0 left-0"
      />
      <PersonAvatar
        name={second.name}
        imageUrl={second.imageUrl}
        size="xs"
        className="absolute right-0 bottom-0 ring-2 ring-background"
      />
    </span>
  );
}

function titleFallback(gt: Gt, kind: SlackRow["conversation"]["kind"]): string {
  return kind === "group-dm" ? gt`Group message` : gt`Unknown person`;
}

function SlackConversationRowImpl({
  environmentId,
  row,
  selected = false,
  viewerId,
  onOpen,
  onDismiss,
}: SlackConversationRowProps) {
  const gt = useGT();
  const title = slackRowTitle(row, viewerId) ?? titleFallback(gt, row.conversation.kind);
  const sender = slackRowPreviewSender(row, viewerId);
  const preview =
    sender === null
      ? row.preview
      : `${sender.kind === "you" ? gt`You` : sender.name}: ${row.preview}`;
  const showCount = row.unread && row.unreadCount !== null && row.unreadCount > 1;
  const body = (
    <>
      <RowFaces faces={slackRowFaces(row, viewerId)} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-2">
          {row.unread ? <span className="sr-only">{`${gt`Unread`}, `}</span> : null}
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-sm",
              row.unread ? "font-medium text-foreground" : "text-foreground/80",
              selected && "text-foreground",
            )}
          >
            {title}
          </span>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
            <RelativeTime timestamp={slackTsToIso(row.ts)} />
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-sm",
              row.readable
                ? row.unread
                  ? "text-foreground/90"
                  : "text-foreground/60"
                : "text-muted-foreground",
            )}
          >
            {row.readable ? preview : gt`Can't show this here`}
          </span>
          {row.unread ? (
            <span className="flex shrink-0 items-center gap-1 text-xs font-medium tabular-nums text-foreground">
              {showCount ? (
                <>
                  <span aria-hidden>{row.unreadCount}</span>
                  <span className="sr-only">
                    {gt`${plural({ count: row.unreadCount }, { one: part`${{ count: row.unreadCount }} new message`, other: part`${{ count: row.unreadCount }} new messages` })}`}
                  </span>
                </>
              ) : null}
              <span aria-hidden className="size-2 rounded-full bg-info" />
            </span>
          ) : null}
        </span>
      </span>
    </>
  );
  const mainClassName = "flex h-15 w-full min-w-0 items-center gap-2.5 px-2.5 text-left";

  return (
    <div
      role="listitem"
      data-slack-row-key={row.key}
      className={cn(
        "group/slack-row relative flex items-center rounded-md [content-visibility:auto] [contain-intrinsic-block-size:60px]",
        selected ? "bg-accent/60" : "hover:bg-accent/40 has-[:focus-visible]:bg-accent/40",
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
          className={cn("absolute inset-0", selected ? "bg-accent/60" : "bg-accent/40")}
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
