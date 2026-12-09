import type { RunId, TurnItemId } from "@t3tools/contracts";

export interface TimelineItemRevealTarget {
  readonly itemId: TurnItemId;
  readonly runId: RunId | null;
}

type TimelineItemRevealer = (target: TimelineItemRevealTarget) => boolean;

const revealersByThreadKey = new Map<string, TimelineItemRevealer>();

/** Registers a mounted chat timeline so side panels (like Trace) can scroll to a turn item. */
export function registerTimelineItemRevealer(
  threadKey: string,
  revealer: TimelineItemRevealer,
): () => void {
  revealersByThreadKey.set(threadKey, revealer);
  return () => {
    if (revealersByThreadKey.get(threadKey) === revealer) {
      revealersByThreadKey.delete(threadKey);
    }
  };
}

export function revealTimelineItem(threadKey: string, target: TimelineItemRevealTarget): boolean {
  return revealersByThreadKey.get(threadKey)?.(target) ?? false;
}
