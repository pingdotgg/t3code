import { useEffect, useEffectEvent, useId } from "react";

import { isPageInView, subscribePageInView } from "../lib/documentActivity";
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

let lastInteractedAt = 0;
const interactionWatchers = new Set<() => void>();
const interactionDocumentRefs = new WeakMap<Document, number>();
const INTERACTION_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel"] as const;
const noteInteraction = () => {
  const now = Date.now();
  const wasIdle = now - lastInteractedAt >= LIVE_REFRESH_IDLE_AFTER_MS;
  lastInteractedAt = now;
  if (wasIdle) for (const resume of interactionWatchers) resume();
};

function listenForInteraction(doc: Document): () => void {
  const count = interactionDocumentRefs.get(doc) ?? 0;
  if (count === 0) {
    for (const event of INTERACTION_EVENTS) {
      doc.addEventListener(event, noteInteraction, { passive: true });
    }
  }
  interactionDocumentRefs.set(doc, count + 1);
  return () => {
    const remaining = (interactionDocumentRefs.get(doc) ?? 0) - 1;
    if (remaining > 0) {
      interactionDocumentRefs.set(doc, remaining);
      return;
    }
    interactionDocumentRefs.delete(doc);
    for (const event of INTERACTION_EVENTS) {
      doc.removeEventListener(event, noteInteraction);
    }
  };
}

function watchInteraction(doc: Document, resume: () => void): () => void {
  if (interactionWatchers.size === 0) lastInteractedAt = Date.now();
  // A pop-out stays in view beside the main window, so work in either one counts.
  const stopListening = [...new Set([document, doc])].map(listenForInteraction);
  interactionWatchers.add(resume);
  return () => {
    interactionWatchers.delete(resume);
    for (const stop of stopListening) stop();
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
  const fallbackViewId = useId();
  const viewId = key ?? fallbackViewId;
  const view = useOwnerWindow();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh interval tied to page visibility and user interaction listeners
  useEffect(() => {
    if (!enabled) return;
    const read = (now: number) => runRefresh(viewId, now);
    const visible = () => isPageInView(view);
    const onArrival = () => {
      const now = Date.now();
      if (now - lastInteractedAt >= LIVE_REFRESH_IDLE_AFTER_MS) return;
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
      if (shouldRefreshOnInterval({ visible: visible(), now, lastRefreshedAt, lastInteractedAt })) {
        read(now);
      }
    };

    let timer: ReturnType<typeof setInterval> | undefined;
    const syncTimer = () => {
      clearInterval(timer);
      timer = visible() && intervalMs !== null ? setInterval(onInterval, intervalMs) : undefined;
    };
    const onVisibilityChange = () => {
      onArrival();
      syncTimer();
    };

    const stopWatchingInteraction = watchInteraction(view.document, () => {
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
    // Returning through the main window also counts for a pop-out in view beside it.
    window.addEventListener("focus", onArrival);
    view.addEventListener("focus", onArrival);
    const stopWatchingView = subscribePageInView(onVisibilityChange, view);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onArrival);
      view.removeEventListener("focus", onArrival);
      stopWatchingView();
      stopWatchingInteraction();
    };
  }, [enabled, viewId, intervalMs, refreshOnShow, view]);
}
