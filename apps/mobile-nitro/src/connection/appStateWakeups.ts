import type { Wakeups } from "@t3tools/client-runtime/connection";

export const NITRO_LONG_BACKGROUND_AFTER_MS = 10_000;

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
}): NitroApplicationActiveWakeup | null {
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
