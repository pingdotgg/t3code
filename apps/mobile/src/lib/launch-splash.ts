import { useSyncExternalStore } from "react";

const state = { hidden: false, welcomeHeld: false };
const listeners = new Set<() => void>();

function update(next: Partial<typeof state>) {
  if (Object.entries(next).every(([key, value]) => state[key as keyof typeof state] === value)) {
    return;
  }
  Object.assign(state, next);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function markLaunchSplashHidden() {
  update({ hidden: true, welcomeHeld: false });
}

/** Runs `task` once the native launch splash is gone. */
export function whenLaunchSplashHidden(task: () => void): void {
  if (state.hidden) {
    task();
    return;
  }
  const stop = subscribe(() => {
    if (!state.hidden) return;
    stop();
    task();
  });
}

/** Whether the native launch splash is gone, so animations behind it are visible. */
export function useLaunchSplashHidden() {
  return useSyncExternalStore(subscribe, () => state.hidden);
}

// Welcome draws frame 0 from bundled images in a few frames; the limit keeps a failed load from
// holding the splash.
const WELCOME_HOLD_MS = 2_000;

/**
 * The launch opens Welcome, whose first frame is the iOS splash image. Keep the splash until
 * Welcome has drawn that frame so the handoff is invisible.
 */
export function holdLaunchSplashForWelcome() {
  if (state.hidden || state.welcomeHeld) return;
  update({ welcomeHeld: true });
  setTimeout(releaseLaunchSplashForWelcome, WELCOME_HOLD_MS);
}

export function releaseLaunchSplashForWelcome() {
  update({ welcomeHeld: false });
}

/** Read in effects: the hold can start in a layout effect of the same commit. */
export function launchSplashWelcomeHeld() {
  return state.welcomeHeld;
}

export function useLaunchSplashWelcomeHeld() {
  return useSyncExternalStore(subscribe, () => state.welcomeHeld);
}
