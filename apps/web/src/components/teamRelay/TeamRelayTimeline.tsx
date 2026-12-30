import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { startsMessageRun } from "@t3tools/client-runtime/state/team-relay-messaging";
import type { TeamRelayChatMessage, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { T, useGT } from "gt-react";
import { ArrowDownIcon } from "lucide-react";
import type { ReactElement, ReactNode, RefObject } from "react";

import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import {
  TeamRelayMessageRow,
  TIMELINE_ROW_OVERFLOW,
  type TeamRelayMessageCapabilities,
  type TeamRelayMessageHandlers,
} from "./TeamRelayMessageRow";
import { cn } from "~/lib/utils";
import { createdAt, type TeamRelayMessageItem } from "./teamRelayChat.logic";

/** Further than this from the end, the newest message is out of view and Jump to latest shows. */
const AWAY_FROM_END_PX = 64;

/** The intro rides as the first row: a list header would sit above LegendList's align-to-end spacer. */
const INTRO_ROW = { kind: "intro", id: "intro" } as const;

export function TeamRelayTimeline({
  listRef,
  status,
  error,
  onRetry,
  stream,
  replies,
  overview,
  intro,
  firstUnread,
  jumpIndex,
  highlightedId,
  today,
  loadingOlder,
  awayFromEnd,
  newCount,
  can,
  handlers,
  busy,
  onAwayChange,
  onStartReached,
  receipt,
  localReplies,
}: {
  /** Command answers only this person sees, after the newest message. */
  readonly localReplies?: ReactNode;
  /** The read-receipt line, shown inside this person's last message. */
  readonly receipt?: { readonly messageId: string; readonly line: ReactNode } | null;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly status: "loading" | "error" | "ready";
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly stream: ReadonlyArray<TeamRelayMessageItem>;
  readonly replies: ReadonlyMap<string, ReadonlyArray<TeamRelayChatMessage>>;
  readonly overview: TeamRelayChatOverview;
  /** The conversation intro; null until the start of history is loaded. */
  readonly intro: ReactElement | null;
  readonly firstUnread: number;
  readonly jumpIndex: number;
  readonly highlightedId: string | undefined;
  readonly today: Date;
  readonly loadingOlder: boolean;
  readonly awayFromEnd: boolean;
  readonly newCount: number;
  readonly can: TeamRelayMessageCapabilities;
  readonly handlers: TeamRelayMessageHandlers;
  readonly busy: boolean;
  readonly onAwayChange: (away: boolean) => void;
  readonly onStartReached: () => void;
}) {
  const gt = useGT();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const dayLabel = (date: Date) => {
    const day = date.toDateString();
    return day === today.toDateString()
      ? gt`Today`
      : day === yesterday.toDateString()
        ? gt`Yesterday`
        : date.toLocaleDateString(undefined, { dateStyle: "long" });
  };

  if (status === "loading")
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div
          className="grid gap-5 px-3 py-4 @md/pane:px-5"
          aria-busy="true"
          aria-label={gt`Loading messages`}
        >
          {[0, 1, 2, 3].map((index) => (
            <div key={index} className="flex gap-2">
              <Skeleton shape="card" className="size-8 shrink-0 @md/pane:size-9" />
              <div className="grid flex-1 gap-1.5">
                <Skeleton className="h-3.5 w-32" />
                <Skeleton className="h-4 w-3/4" />
              </div>
            </div>
          ))}
        </div>
        {localReplies}
      </div>
    );
  if (status === "error")
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="grid justify-items-start gap-2 px-3 py-4 @md/pane:px-5" role="alert">
          <p className="text-destructive text-sm">{error}</p>
          <Button size="xs" variant="outline" onClick={onRetry}>
            <T>Try again</T>
          </Button>
        </div>
        {localReplies}
      </div>
    );
  if (stream.length === 0)
    return (
      <div className="flex min-h-0 flex-1 flex-col justify-end overflow-y-auto">
        {intro}
        {localReplies}
      </div>
    );

  const offset = intro ? 1 : 0;
  const rows = intro ? [INTRO_ROW, ...stream] : stream;
  // Reads the list's real geometry: a row that grows or shrinks after layout (an image
  // preview decoding) changes how far the end is without any scroll event.
  const measureAway = () => {
    const node = listRef.current?.getScrollableNode();
    if (!node) return;
    const away = node.scrollHeight - node.scrollTop - node.clientHeight > AWAY_FROM_END_PX;
    if (away !== awayFromEnd) onAwayChange(away);
  };
  return (
    <>
      <div className="relative min-h-0 flex-1">
        <LegendList
          ref={listRef}
          onScroll={measureAway}
          onItemSizeChanged={() => requestAnimationFrame(measureAway)}
          data={rows}
          keyExtractor={(item) => item.id}
          estimatedItemSize={60}
          alignItemsAtEnd
          maintainScrollAtEnd
          maintainVisibleContentPosition
          initialScrollIndex={(jumpIndex >= 0 ? jumpIndex : stream.length - 1) + offset}
          onStartReached={onStartReached}
          tabIndex={-1}
          data-workspace-focus-default
          showsHorizontalScrollIndicator={false}
          className={cn(
            "messages-timeline-scroll h-full min-h-0 overscroll-y-contain [overflow-anchor:none]",
            TIMELINE_ROW_OVERFLOW,
          )}
          aria-label={gt`Messages`}
          ListHeaderComponent={
            loadingOlder ? (
              <p className="px-5 py-2 text-center text-messaging-muted text-xs" role="status">
                {gt`Loading older messages…`}
              </p>
            ) : undefined
          }
          // The typing line floats just above the composer, over the list's bottom edge.
          ListFooterComponent={
            <>
              {localReplies}
              <div aria-hidden className="h-6" />
            </>
          }
          renderItem={({ item, index: row }) => {
            if ("kind" in item) return intro;
            const index = row - offset;
            const previous = stream[index - 1];
            const date = new Date(createdAt(item) * 1000);
            const divider =
              !previous ||
              date.toDateString() !== new Date(createdAt(previous) * 1000).toDateString();
            const unread = index === firstUnread;
            const compact =
              !divider &&
              !unread &&
              previous !== undefined &&
              !previous.removed &&
              !item.removed &&
              !startsMessageRun(previous.message, item.message, overview.people);
            const responses = replies.get(item.id);
            return (
              <div className="messages-timeline-row-frame" data-timeline-row-kind="message">
                {divider && (
                  <div className="relative my-3 flex items-center justify-center px-3 @md/pane:px-5">
                    <span
                      aria-hidden
                      className="absolute inset-x-3 h-px bg-input @md/pane:inset-x-5"
                    />
                    <span className="relative inline-flex h-6 items-center rounded-full border border-input bg-messaging-elevated px-3 font-semibold text-foreground text-xs shadow-xs">
                      {dayLabel(date)}
                    </span>
                  </div>
                )}
                {unread && (
                  <div
                    role="separator"
                    aria-label={gt`New messages`}
                    className="relative my-1 flex items-center px-3 @md/pane:px-5"
                  >
                    <span aria-hidden className="h-px flex-1 bg-destructive" />
                    <span className="ms-2 font-semibold text-destructive-foreground text-xs">
                      {gt`New`}
                    </span>
                  </div>
                )}
                <TeamRelayMessageRow
                  item={item}
                  compact={compact}
                  overview={overview}
                  recentReplies={responses?.slice(-3)}
                  thread={
                    item.message.rootId
                      ? null
                      : {
                          count: Math.max(item.message.replyCount ?? 0, responses?.length ?? 0),
                          today,
                        }
                  }
                  can={can}
                  handlers={handlers}
                  highlighted={highlightedId === item.id}
                  busy={busy}
                  receipt={receipt?.messageId === item.id ? receipt.line : undefined}
                />
              </div>
            );
          }}
        />
        {/* Floats over the list's bottom edge: a row of its own would shrink the list and push
            the newest message out of view just as the pill appears. */}
        {awayFromEnd ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center px-3 @md/pane:px-5">
            <button
              type="button"
              className="pointer-events-auto inline-flex h-8 items-center gap-2 rounded-full border bg-messaging-elevated px-3 font-medium text-foreground text-sm shadow-md outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              onClick={() =>
                void listRef.current
                  ?.scrollToEnd({ animated: false })
                  .then(() => requestAnimationFrame(measureAway))
              }
            >
              <ArrowDownIcon aria-hidden className="size-4" />
              {newCount > 0 ? (
                <>
                  <span className="rounded-full bg-primary px-1.5 font-semibold text-primary-foreground text-xs tabular-nums">
                    {newCount}
                  </span>
                  {gt`New messages`}
                </>
              ) : (
                gt`Jump to latest`
              )}
            </button>
          </div>
        ) : null}
      </div>
    </>
  );
}
