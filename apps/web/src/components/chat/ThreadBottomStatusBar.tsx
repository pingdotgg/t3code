import type { ThreadSyncPhase } from "@t3tools/client-runtime/state/threads";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { ThreadNow, ThreadSyncStatus, type ThreadNowItem } from "./ThreadNow";

export interface ThreadBottomStatusBarProps {
  readonly threadKey: string;
  readonly deliveryStatus: ReactNode;
  readonly attention: ThreadNowItem | null;
  readonly work: ThreadNowItem | null;
  readonly goal: ThreadNowItem | null;
  readonly threadStatusLine: ReactNode;
  readonly syncPhase: ThreadSyncPhase | null;
  readonly embedded: boolean;
}

/**
 * Full-width status bar below the chat composer. Holds thread status lines (background work,
 * attention, goal, snooze/settled, sync) and delivery labels so nothing pins above the composer,
 * and renders nothing when every slot is empty.
 */
export function ThreadBottomStatusBar({
  threadKey,
  deliveryStatus,
  attention,
  work,
  goal,
  threadStatusLine,
  syncPhase,
  embedded,
}: ThreadBottomStatusBarProps) {
  const hasThreadNow = attention !== null || work !== null || goal !== null;
  const hasStatusLines = hasThreadNow || threadStatusLine !== null || syncPhase !== null;
  if (!hasStatusLines && deliveryStatus === null) return null;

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
        {deliveryStatus !== null ? (
          <div className="flex min-h-5 max-w-full shrink-0 items-center px-1">{deliveryStatus}</div>
        ) : null}
      </div>
    </div>
  );
}
