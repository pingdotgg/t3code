import { minuteTick } from "@t3tools/client-runtime/clock";
import type { DesktopCalendarEvents } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

/** How long a read of the Mac's calendar is reused; under a minute so each minute tick re-reads. */
const CALENDAR_CACHE_MS = 45_000;
const FOCUS_REFRESH_MS = 5_000;

const unavailable: DesktopCalendarEvents = { access: "unavailable", events: [] };
let snapshot: DesktopCalendarEvents = unavailable;
let readAt: { at: number; day: string } | null = null;
let reading: Promise<void> | undefined;
const listeners = new Set<() => void>();

const dayKey = (at: number) => new Date(at).toDateString();

/**
 * Reads today's and tomorrow's events again once the last read is `maxAge` old or from another
 * day. Without the desktop bridge (the browser, other platforms) it stays unavailable.
 */
function refreshCalendarIfStale(maxAge = CALENDAR_CACHE_MS) {
  const bridge = window.desktopBridge?.appleCalendar;
  const now = Date.now();
  if (!bridge || reading) return;
  if (readAt !== null && now - readAt.at < maxAge && readAt.day === dayKey(now)) return;
  reading = bridge
    .events()
    .then((value) => {
      snapshot = value;
      readAt = { at: Date.now(), day: dayKey(Date.now()) };
      listeners.forEach((notify) => notify());
    })
    // A failed read is asked again on the next focus or tick.
    .catch(() => {})
    .finally(() => {
      reading = undefined;
    });
}

const onFocus = () => refreshCalendarIfStale(FOCUS_REFRESH_MS);
const onVisible = () => {
  if (document.visibilityState === "visible") onFocus();
};
const onMinute = () => refreshCalendarIfStale();
let stopTicking: (() => void) | undefined;

function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    stopTicking = minuteTick.subscribe(onMinute);
  }
  listeners.add(listener);
  refreshCalendarIfStale();
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onVisible);
    stopTicking?.();
    stopTicking = undefined;
  };
}

const read = () => snapshot;

/** The Mac calendar's events for today and tomorrow, with whether access was granted. */
export function useCalendarEvents(): DesktopCalendarEvents {
  return useSyncExternalStore(subscribe, read, () => unavailable);
}
