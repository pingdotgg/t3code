import { useEffect, useEffectEvent, useId } from "react";

import { useOwnerWindow } from "../lib/ownerWindow";

export const LIVE_REFRESH_MIN_INTERVAL_MS = 10_000;

const LIVE_REFRESH_INTERVAL_MS = 5 * 60_000;

const LIVE_REFRESH_IDLE_AFTER_MS = 6 * 60_000;

function shouldLiveRefresh(input: {
  readonly visible: boolean;
  readonly now: number;
  readonly lastRefreshedAt: number;
}): boolean {
  return input.visible && input.now - input.lastRefreshedAt >= LIVE_REFRESH_MIN_INTERVAL_MS;
}

/**
 * A view nobody has read this session is left alone: mounting it starts its own read, and
 * refreshing on top of that cancels the request in flight and pays for the same answer twice.
 */
function shouldRefreshOnArrival(input: {
  readonly visible: boolean;
  readonly now: number;
  readonly lastRefreshedAt: number | undefined;
}): boolean {
  return (
    input.lastRefreshedAt !== undefined &&
    shouldLiveRefresh({ ...input, lastRefreshedAt: input.lastRefreshedAt })
  );
}

function shouldRefreshOnInterval(input: {
  readonly visible: boolean;
  readonly now: number;
  readonly lastRefreshedAt: number;
  readonly lastInteractedAt: number;
}): boolean {
  return (
    input.now - input.lastInteractedAt < LIVE_REFRESH_IDLE_AFTER_MS && shouldLiveRefresh(input)
  );
}

// Survive remounts so returning to a view does not make fresh reads look overdue.
const lastRefreshedAtByView = new Map<string, number>();

const INTERACTION_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel"] as const;
const activityByDocument = new WeakMap<Document, ReturnType<typeof createActivity>>();

function createActivity() {
  const watchers = new Set<() => void>();
  const activity = {
    lastInteractedAt: Date.now(),
    watchers,
    noteInteraction() {
      const now = Date.now();
      const wasIdle = now - activity.lastInteractedAt >= LIVE_REFRESH_IDLE_AFTER_MS;
      activity.lastInteractedAt = now;
      if (wasIdle) for (const resume of watchers) resume();
    },
  };
  return activity;
}

function watchInteraction(doc: Document, resume: () => void) {
  const activity = activityByDocument.get(doc) ?? createActivity();
  if (activity.watchers.size === 0) {
    activityByDocument.set(doc, activity);
    for (const event of INTERACTION_EVENTS) {
      doc.addEventListener(event, activity.noteInteraction, { passive: true });
    }
  }
  activity.watchers.add(resume);
  return {
    activity,
    stop() {
      activity.watchers.delete(resume);
      if (activity.watchers.size > 0) return;
      activityByDocument.delete(doc);
      for (const event of INTERACTION_EVENTS) {
        doc.removeEventListener(event, activity.noteInteraction);
      }
    },
  };
}

export function useLiveRefresh(
  /** Returns `false` when it skipped the read, so the skip starts no cooldown. */
  refresh: (() => boolean | void) | null,
  options: {
    readonly enabled?: boolean;
    readonly key?: string;
    /** `null` turns off the periodic refresh, for a read too costly to repeat unasked. */
    readonly intervalMs?: number | null;
    /**
     * Refresh every time the view is enabled unless it read within the floor, skipping the
     * first-read rule: for a view that stays mounted while hidden, so its mount-time read can be
     * long stale when shown.
     */
    readonly refreshOnShow?: boolean;
  } = {},
): void {
  const {
    enabled = true,
    key,
    intervalMs = LIVE_REFRESH_INTERVAL_MS,
    refreshOnShow = false,
  } = options;
  const runRefresh = useEffectEvent((viewId: string, now: number) => {
    if (refresh !== null && refresh() !== false) lastRefreshedAtByView.set(viewId, now);
  });
  const owner = useOwnerWindow();
  const fallbackViewId = useId();
  const viewId = key ?? fallbackViewId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh interval tied to page visibility and user interaction listeners
  useEffect(() => {
    if (!enabled) return;
    const read = (now: number) => runRefresh(viewId, now);
    const doc = owner.document;
    const visible = () => doc.visibilityState === "visible";
    const onArrival = () => {
      const now = Date.now();
      if (now - activity.lastInteractedAt >= LIVE_REFRESH_IDLE_AFTER_MS) return;
      const lastRefreshedAt = lastRefreshedAtByView.get(viewId);
      if (lastRefreshedAt === undefined) {
        // A refreshOnShow view's first read may have been skipped; seeding here would fake one.
        if (refreshOnShow) {
          if (visible()) read(now);
        } else lastRefreshedAtByView.set(viewId, now);
        return;
      }
      if (shouldRefreshOnArrival({ visible: visible(), now, lastRefreshedAt })) read(now);
    };
    const onInterval = () => {
      const now = Date.now();
      const lastRefreshedAt = lastRefreshedAtByView.get(viewId) ?? now;
      if (
        shouldRefreshOnInterval({
          visible: visible(),
          now,
          lastRefreshedAt,
          lastInteractedAt: activity.lastInteractedAt,
        })
      ) {
        read(now);
      }
    };

    let timer: number | undefined;
    const syncTimer = () => {
      owner.clearInterval(timer);
      timer =
        visible() && intervalMs !== null ? owner.setInterval(onInterval, intervalMs) : undefined;
    };
    const onVisibilityChange = () => {
      onArrival();
      syncTimer();
    };

    const { activity, stop } = watchInteraction(doc, () => {
      onArrival();
      syncTimer();
    });
    if (refreshOnShow) {
      const now = Date.now();
      const lastRefreshedAt = lastRefreshedAtByView.get(viewId);
      if (lastRefreshedAt === undefined || now - lastRefreshedAt >= LIVE_REFRESH_MIN_INTERVAL_MS) {
        read(now);
      }
    } else onArrival();
    syncTimer();
    owner.addEventListener("focus", onArrival);
    doc.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      owner.clearInterval(timer);
      owner.removeEventListener("focus", onArrival);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      stop();
    };
  }, [enabled, viewId, intervalMs, refreshOnShow, owner]);
}
