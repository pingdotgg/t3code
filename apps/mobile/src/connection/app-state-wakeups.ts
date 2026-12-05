import type { Wakeups } from "@t3tools/client-runtime/connection";

const MOBILE_LONG_BACKGROUND_AFTER_MS = 10_000;

export type MobileApplicationActiveWakeup = Extract<
  Wakeups.ConnectionWakeup,
  "application-active-probe" | "application-active-long"
>;

interface GlobalPerfProbe {
  readonly mark?: (name: string) => void;
}

/** Emits an optional performance probe mark when the benchmark/behavior probe is installed. */
export function markPerfProbe(name: string): void {
  const probe = (globalThis as { readonly __t3PerfProbe?: GlobalPerfProbe }).__t3PerfProbe;
  probe?.mark?.(name);
}

export function mobileApplicationActiveWakeup(
  backgroundedAtMs: number | null,
  activeAtMs: number,
): MobileApplicationActiveWakeup | null {
  // iOS goes inactive without suspending for Control Center, alerts, and the app switcher.
  if (backgroundedAtMs === null) return null;
  return activeAtMs - backgroundedAtMs >= MOBILE_LONG_BACKGROUND_AFTER_MS
    ? "application-active-long"
    : "application-active-probe";
}

/**
 * Tracks AppState transitions into background and active, emitting perf marks immediately and
 * returning the wakeup signal for prompt warm-resume reconnect/reconcile.
 */
export function createMobileAppStateWakeupTracker(options: {
  readonly initialState: string | null | undefined;
  readonly now: () => number;
  readonly onBackground?: () => void;
  readonly onWakeup: (wakeup: MobileApplicationActiveWakeup) => void;
}) {
  let backgroundedAtMs: number | null =
    options.initialState === "background" ? options.now() : null;

  return {
    handleAppStateChange(state: string): void {
      if (state === "background") {
        backgroundedAtMs = options.now();
        markPerfProbe("app:background");
        options.onBackground?.();
        return;
      }
      if (state === "active") {
        markPerfProbe("app:active");
        const wakeup = mobileApplicationActiveWakeup(backgroundedAtMs, options.now());
        backgroundedAtMs = null;
        if (wakeup !== null) {
          markPerfProbe(`wakeup:${wakeup}`);
          options.onWakeup(wakeup);
        }
      }
    },
  };
}
