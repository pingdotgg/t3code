import type { Wakeups } from "@t3tools/client-runtime/connection";

export const NITRO_LONG_BACKGROUND_AFTER_MS = 10_000;
/** A process that becomes active this soon after it started is launching, not returning. */
export const NITRO_LAUNCH_ACTIVATION_WITHIN_MS = 5_000;

export type NitroApplicationActiveWakeup = Extract<
  Wakeups.ConnectionWakeup,
  "application-active-probe" | "application-active-long"
>;

/**
 * Classifies a return to `active` as a brief switch (`probe`) or a long suspension (`long`).
 * Prefers the native background duration recorded synchronously when iOS entered background,
 * because a queued JS `background` callback can otherwise run only after the app resumes hours
 * later and misclassify a 15-hour suspension as a 5 ms switch.
 */
export function resolveNitroApplicationActiveWakeup(input: {
  readonly nativeBackgroundDurationMs: number | undefined;
  readonly fallbackBackgroundedAtMs: number | null;
  readonly nowMs: number;
  /** When the process started, until its first activation; `null` after that. */
  readonly launchedAtMs?: number | null;
}): NitroApplicationActiveWakeup | null {
  // A launch starts in `background` and has nothing to check yet: its connections are just
  // opening. A process the system started in the background and showed later is a return.
  if (
    input.launchedAtMs != null &&
    input.nowMs - input.launchedAtMs < NITRO_LAUNCH_ACTIVATION_WITHIN_MS
  ) {
    return null;
  }
  if (
    input.nativeBackgroundDurationMs !== undefined &&
    Number.isFinite(input.nativeBackgroundDurationMs) &&
    input.nativeBackgroundDurationMs >= 0
  ) {
    return input.nativeBackgroundDurationMs >= NITRO_LONG_BACKGROUND_AFTER_MS
      ? "application-active-long"
      : "application-active-probe";
  }
  // iOS goes inactive without suspending for Control Center, alerts, and the app switcher.
  if (input.fallbackBackgroundedAtMs === null) return null;
  return input.nowMs - input.fallbackBackgroundedAtMs >= NITRO_LONG_BACKGROUND_AFTER_MS
    ? "application-active-long"
    : "application-active-probe";
}

/**
 * Returns a function that takes each new app state and answers whether the app just came back
 * from the background. Control Center, alerts and the app switcher only make it `inactive`.
 */
export function createForegroundReturnTracker(initialState: string): (state: string) => boolean {
  let backgrounded = initialState === "background";
  return (state) => {
    if (state === "background") backgrounded = true;
    if (state !== "active" || !backgrounded) return false;
    backgrounded = false;
    return true;
  };
}
