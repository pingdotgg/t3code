import { useLayoutEffect, useSyncExternalStore } from "react";

import { markLaunchRowsCommitted } from "../../lib/launchPaintGate";

type LaunchList = "home" | "sidebar";

/**
 * Whether the launch splash still waits for a thread list. A list holds the splash while it
 * has cached rows to lay out, so the first frame after the splash shows them.
 */
export function createLaunchSplashHomeRows() {
  const holds = { home: 0, sidebar: 0 };
  let homeCovered = false;
  let settled = false;
  const listeners = new Set<() => void>();
  const pending = () => !settled && (holds.sidebar > 0 || (!homeCovered && holds.home > 0));
  const change = (apply: () => void) => {
    const before = pending();
    apply();
    if (pending() !== before) for (const listener of listeners) listener();
  };
  return {
    pending,
    /**
     * A list has rows that are not laid out yet. Call the returned release when it no
     * longer has them or unmounts; rows that come later can hold again.
     */
    hold: (list: LaunchList = "home") => {
      let held = true;
      change(() => {
        holds[list] += 1;
      });
      return () => {
        if (!held) return;
        held = false;
        change(() => {
          holds[list] -= 1;
        });
      };
    },
    /** The launch opened another route. It covers Home, but not a split layout's sidebar. */
    coverHome: () =>
      change(() => {
        homeCovered = true;
      }),
    /**
     * The rows are laid out, or the splash is gone. It is final: lists that mount after the
     * launch must not hold anything.
     */
    settle: () =>
      change(() => {
        settled = true;
      }),
    subscribe: (onChange: () => void) => {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
  };
}

const homeRows = createLaunchSplashHomeRows();

export const holdLaunchSplashForHomeRows = homeRows.hold;
export const settleLaunchSplashHomeRows = homeRows.settle;
export const coverLaunchSplashHome = homeRows.coverHome;
export const launchSplashHomeRowsPending = homeRows.pending;

/**
 * Holds the splash while a list has rows to lay out. Its `onLoad` calls `settleLaunchSplashHomeRows`.
 */
export function useLaunchSplashHold(hasRowsToLayOut: boolean, list: LaunchList = "home"): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the native launch splash, which is outside React, until the rows are gone or this list unmounts; a layout effect runs before the splash hides in this commit
  useLayoutEffect(() => {
    if (!hasRowsToLayOut) return undefined;
    markLaunchRowsCommitted();
    return holdLaunchSplashForHomeRows(list);
  }, [hasRowsToLayOut, list]);
}

export function useLaunchSplashHomeRowsPending(): boolean {
  return useSyncExternalStore(homeRows.subscribe, homeRows.pending);
}

/**
 * Whether the native splash can hide: after the cached shells are read and Home's list has
 * laid out their rows. One limit ends both waits.
 */
export function splashCanHide(input: {
  readonly preferencesReady: boolean;
  readonly shellCachesRead: boolean;
  readonly homeRowsPending: boolean;
  readonly waitEnded: boolean;
}): boolean {
  if (!input.preferencesReady) return false;
  return input.waitEnded || (input.shellCachesRead && !input.homeRowsPending);
}
