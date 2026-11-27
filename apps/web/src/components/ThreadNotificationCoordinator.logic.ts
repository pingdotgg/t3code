import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  effectiveSnoozed,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import type {
  DesktopThreadNotification,
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../i18n/messages";

const MAX_DESKTOP_NOTIFICATION_TITLE_LENGTH = 200;
const MAX_DESKTOP_NOTIFICATION_BODY_LENGTH = 350;
const MAX_DESKTOP_NOTIFICATION_ACTION_LABEL_LENGTH = 64;
const DEFAULT_DESKTOP_NOTIFICATION_TITLE = "T3 Code";

function stripTrailingHighSurrogate(value: string): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code < 0xd800 || code > 0xdbff) break;
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function normalizeNotificationText(value: string, maxLength: number): string {
  return stripTrailingHighSurrogate(value.trim().slice(0, maxLength)).trim();
}

function normalizeRequiredNotificationText(
  value: string,
  maxLength: number,
  fallback: string,
): string {
  const normalized = normalizeNotificationText(value, maxLength);
  return normalized.length > 0 ? normalized : normalizeNotificationText(fallback, maxLength);
}

export function buildDesktopThreadNotification(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly body: string;
  readonly actionLabel: string;
}): DesktopThreadNotification {
  return {
    environmentId: input.environmentId,
    threadId: input.threadId,
    title: normalizeRequiredNotificationText(
      input.title,
      MAX_DESKTOP_NOTIFICATION_TITLE_LENGTH,
      DEFAULT_DESKTOP_NOTIFICATION_TITLE,
    ),
    body: normalizeNotificationText(input.body, MAX_DESKTOP_NOTIFICATION_BODY_LENGTH),
    actionLabel: normalizeRequiredNotificationText(
      input.actionLabel,
      MAX_DESKTOP_NOTIFICATION_ACTION_LABEL_LENGTH,
      m(msg("Open thread")),
    ),
  };
}

export function createWindowsThreadNotificationTracker() {
  let bannerTarget: ScopedThreadRef | null = null;
  const unreadKeys = new Set<string>();
  return {
    record(target: ScopedThreadRef, options?: { readonly updateBanner?: boolean }): number {
      unreadKeys.add(threadKey(target));
      if (options?.updateBanner !== false) {
        bannerTarget = target;
      }
      return unreadKeys.size;
    },
    clearBanner(target?: ScopedThreadRef): boolean {
      if (bannerTarget === null) return false;
      if (
        target !== undefined &&
        (bannerTarget.environmentId !== target.environmentId ||
          bannerTarget.threadId !== target.threadId)
      ) {
        return false;
      }
      bannerTarget = null;
      return true;
    },
    prune(shouldRemove: (key: string) => boolean): {
      readonly unreadCount: number;
      readonly countChanged: boolean;
      readonly dismissBanner: boolean;
    } {
      const previousCount = unreadKeys.size;
      for (const key of unreadKeys) {
        if (shouldRemove(key)) unreadKeys.delete(key);
      }
      const dismissBanner = bannerTarget !== null && shouldRemove(threadKey(bannerTarget));
      if (dismissBanner) {
        bannerTarget = null;
      }
      return {
        unreadCount: unreadKeys.size,
        countChanged: unreadKeys.size !== previousCount,
        dismissBanner,
      };
    },
    clear(): { readonly hadUnread: boolean; readonly hadBanner: boolean } {
      const hadUnread = unreadKeys.size > 0;
      const hadBanner = bannerTarget !== null;
      unreadKeys.clear();
      bannerTarget = null;
      return { hadUnread, hadBanner };
    },
  };
}

export type ThreadNotificationKind = "input" | "completion";

export interface ThreadNotificationObservation {
  /** Status and request key, or status and run without a request, while the thread needs attention. */
  readonly attention: string | null;
  /** The pending request's id, when it has one; null whenever attention is. */
  readonly requestId: string | null;
  /** The thread is idle and its latest run completed. */
  readonly settled: boolean;
  /** When the latest run completed, if it did. */
  readonly completedAt: number | null;
  /** The latest run answers a background-work progress wake, like a Monitor line. */
  readonly backgroundWake: boolean;
}

/** Matches the push relay's completion confirmation: a final wake can start right after a progress wake. */
export const RELEASED_COMPLETION_GRACE_MS = 5_000;

/**
 * Whether completion notifications are suppressed by snooze. A completion that landed
 * during the snooze stays suppressed even when its update is processed after the wake.
 */
export function isSnoozedForNotification(
  thread: ThreadSnoozeShell,
  completedAt: number | null,
  now: number,
): boolean {
  if (effectiveSnoozed(thread, { now: new Date(now).toISOString() })) return true;
  if (completedAt === null) return false;
  if (thread.snoozedAt != null && completedAt < Date.parse(thread.snoozedAt)) return false;
  return effectiveSnoozed(thread, { now: new Date(completedAt).toISOString() });
}

export function createThreadNotificationGate<Key>(
  notify: (key: Key, kind: ThreadNotificationKind) => void,
) {
  // The newest completion already notified, or deliberately skipped.
  const handled = new Map<Key, number>();
  // Wake completions waiting out the grace, by completion time; no timer while paused.
  const releases = new Map<
    Key,
    { readonly at: number; readonly timer: ReturnType<typeof setTimeout> | undefined }
  >();
  const release = (key: Key, at: number) => {
    const timer = setTimeout(() => {
      releases.delete(key);
      handled.set(key, at);
      notify(key, "completion");
    }, RELEASED_COMPLETION_GRACE_MS);
    releases.set(key, { at, timer });
  };
  const skip = (key: Key, at: number | null) => {
    if (at !== null && at > (handled.get(key) ?? -Infinity)) handled.set(key, at);
  };
  const cancel = (key: Key) => {
    clearTimeout(releases.get(key)?.timer);
    releases.delete(key);
  };
  // Attention keys with a request id seen since the thread last stopped needing attention.
  const attended = new Map<Key, Set<string>>();
  const attend = (
    key: Key,
    prior: ThreadNotificationObservation | undefined,
    next: ThreadNotificationObservation,
  ): boolean => {
    if (next.attention === null) {
      attended.delete(key);
      return false;
    }
    if (next.requestId === null) return next.attention !== prior?.attention;
    const seen = attended.get(key);
    if (seen?.has(next.attention)) return false;
    if (seen) seen.add(next.attention);
    else attended.set(key, new Set([next.attention]));
    return true;
  };
  return {
    observe(
      key: Key,
      prior: ThreadNotificationObservation | undefined,
      next: ThreadNotificationObservation,
      options: { readonly archived: boolean; readonly quiet: boolean; readonly snoozed: boolean },
    ): void {
      // The grace survives updates that keep the wake's completion; anything else cancels it.
      const pending = releases.get(key);
      const silenced = options.archived || options.quiet || options.snoozed;
      if (pending?.at === next.completedAt && !silenced) {
        if (pending.timer === undefined) release(key, pending.at);
        return;
      }
      cancel(key);
      // The first sighting, archived or snoozed threads, and stopped or silent runs never notify completion.
      if (!prior || silenced) skip(key, next.completedAt);
      const fresh = attend(key, prior, next);
      if (!prior || options.archived) return;
      if (fresh) {
        notify(key, "input");
        return;
      }
      const at = next.completedAt;
      if (!next.settled || at === null || at <= (handled.get(key) ?? -Infinity)) return;
      if (next.backgroundWake) {
        release(key, at);
        return;
      }
      handled.set(key, at);
      notify(key, "completion");
    },
    /** Stops grace timers while the snapshot is stale; the next observation restarts or drops them. */
    pause(): void {
      for (const [key, { at, timer }] of releases) {
        clearTimeout(timer);
        releases.set(key, { at, timer: undefined });
      }
    },
    /** Forgets threads that left the snapshot. */
    retain(keys: ReadonlySet<Key>): void {
      for (const key of handled.keys()) if (!keys.has(key)) handled.delete(key);
      for (const key of releases.keys()) if (!keys.has(key)) cancel(key);
      for (const key of attended.keys()) if (!keys.has(key)) attended.delete(key);
    },
    clear(): void {
      for (const key of releases.keys()) cancel(key);
      handled.clear();
      attended.clear();
    },
  };
}
