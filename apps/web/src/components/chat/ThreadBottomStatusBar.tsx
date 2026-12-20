import type { ThreadSyncPhase } from "@t3tools/client-runtime/state/threads";
import { part, plural, useGT } from "gt-react";
import { Clock3Icon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { InlineButton } from "../ui/button";
import { ThreadNow, ThreadSyncStatus, type ThreadNowItem } from "./ThreadNow";

export interface ThreadBottomStatusBarProps {
  readonly threadKey: string;
  readonly attention: ThreadNowItem | null;
  readonly work: ThreadNowItem | null;
  readonly goal: ThreadNowItem | null;
  readonly threadStatusLine: ReactNode;
  readonly syncPhase: ThreadSyncPhase | null;
  readonly queuedMessageCount: number;
  readonly onJumpToQueuedMessages: () => void;
  readonly embedded: boolean;
}

/**
 * Full-width status bar below the chat composer. Holds thread status lines (background work,
 * attention, goal, snooze/settled, sync) and a jump link to queued messages at the end of the
 * conversation, and renders nothing when every slot is empty.
 */
export function ThreadBottomStatusBar({
  threadKey,
  attention,
  work,
  goal,
  threadStatusLine,
  syncPhase,
  queuedMessageCount,
  onJumpToQueuedMessages,
  embedded,
}: ThreadBottomStatusBarProps) {
  const gt = useGT();
  const hasThreadNow = attention !== null || work !== null || goal !== null;
  const hasStatusLines = hasThreadNow || threadStatusLine !== null || syncPhase !== null;
  if (!hasStatusLines && queuedMessageCount === 0) return null;

  return (
    <div
      data-slot="thread-status-bar"
      className={cn(
        "shrink-0 border-t border-border/60 bg-background px-2 text-xs text-muted-foreground",
        !embedded && "pb-safe",
      )}
    >
      <div className="flex flex-wrap items-start gap-x-2 gap-y-1 py-1.5">
        {hasStatusLines ? (
          <div
            className={cn(
              "flex min-w-0 flex-1 basis-56 flex-col gap-1",
              // ThreadNow, ThreadStatusLine and ThreadSyncStatus default to the centered timeline
              // lane with bottom spacing; in the status bar they span full width without extra gap.
              "[&>div]:mx-0 [&>div]:max-w-none",
              "[&_[data-thread-now-line]]:mx-0 [&_[data-thread-now-line]]:min-h-5 [&_[data-thread-now-line]]:max-w-none [&_[data-thread-now-line]]:items-center [&_[data-thread-now-line]]:pb-0 [&_[data-thread-now-line]]:has-[+[role=region]]:pb-1",
              "[&_[data-thread-now-line]>span:last-child]:whitespace-nowrap",
              "[&_[role=region]>div>div]:mb-0.5 [&_[role=region]>div>div]:max-h-[min(24rem,40dvh)]",
              "[&_[data-chat-thread-status-line]]:mx-0 [&_[data-chat-thread-status-line]]:min-h-5 [&_[data-chat-thread-status-line]]:max-w-none [&_[data-chat-thread-status-line]]:pb-0 [&_[data-chat-thread-status-line]_[data-slot=inline-button]]:whitespace-nowrap",
              "[&_[data-composer-sync-status]]:mx-0 [&_[data-composer-sync-status]]:min-h-5 [&_[data-composer-sync-status]]:max-w-none",
            )}
          >
            {hasThreadNow ? (
              <ThreadNow key={threadKey} attention={attention} work={work} goal={goal} />
            ) : null}
            {threadStatusLine}
            {syncPhase === null ? null : <ThreadSyncStatus phase={syncPhase} />}
          </div>
        ) : null}
        {queuedMessageCount > 0 ? (
          <div className="flex min-h-5 shrink-0 items-center px-1">
            <InlineButton
              tone="muted"
              touchTarget="padded"
              data-slot="queued-messages-jump"
              onClick={onJumpToQueuedMessages}
            >
              <Clock3Icon aria-hidden className="me-1 size-3.5 shrink-0" />
              <span>
                {gt`${plural(
                  { count: queuedMessageCount },
                  {
                    one: part`${{ count: queuedMessageCount }} queued message`,
                    other: part`${{ count: queuedMessageCount }} queued messages`,
                  },
                )}`}
              </span>
            </InlineButton>
          </div>
        ) : null}
      </div>
    </div>
  );
}
