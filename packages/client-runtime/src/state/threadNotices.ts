import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { threadLimitRecoveryOwnsSnooze } from "./threadExecution.ts";
import {
  effectiveSnoozed,
  isIndefiniteSnooze,
  isThreadWokeUnseen,
  snoozeWakeLabel,
  threadWokeAt,
} from "./threadSettled.ts";
import type { EnvironmentThreadShell } from "./models.ts";

/** A connection still retrying on its own; short enough for a thread header's subtitle. */
export function connectionRetryLabel(
  input: {
    readonly connectionError: string | null;
    readonly connectionState: EnvironmentConnectionPhase;
    readonly connectionAwaitingApproval?: boolean;
  },
  resolve: M = mSource,
): string | null {
  if (input.connectionState === "reconnecting" && input.connectionAwaitingApproval) {
    return resolve(msg("Awaiting device approval"));
  }
  if (input.connectionState !== "connecting" && input.connectionState !== "reconnecting") {
    return null;
  }
  return input.connectionError === null
    ? resolve(msg("Reconnecting…"))
    : resolve(msg("Retrying connection…"));
}

/** Why a thread's environment is out of reach until the user reconnects it, else null. */
export function connectionUnavailableLabel(
  input: {
    readonly connectionError: string | null;
    readonly connectionState: EnvironmentConnectionPhase;
    readonly environmentLabel: string | null;
  },
  resolve: M = mSource,
): string | null {
  const environmentLabel = input.environmentLabel ?? resolve(msg("Environment"));
  switch (input.connectionState) {
    case "offline":
      return resolve(msg("You are offline"));
    case "unsupported":
      return resolve(msg("Client not supported"));
    case "error":
      return input.connectionError
        ? resolve(
            msg`Failed to connect to ${{ environmentLabel }}: ${{ connectionError: input.connectionError }}`,
          )
        : resolve(msg`Failed to connect to ${{ environmentLabel }}`);
    case "available":
      return resolve(msg`${{ environmentLabel }} is not connected`);
    case "connecting":
    case "reconnecting":
    case "connected":
      return null;
  }
}

export interface ThreadLifecyclePresentation {
  readonly state: "snoozed" | "settled" | "woke";
  readonly label: string;
  /** Wakes, un-settles or dismisses, by `state`. */
  readonly actionLabel: string;
  readonly pendingLabel: string;
  /** When the thread woke, for a dismissal; set for "woke". */
  readonly wokeAt: string | null;
}

/** The line that closes a snoozed, settled or just woken thread, or null for any other. */
export function presentThreadLifecycle(
  thread: EnvironmentThreadShell,
  now: string,
  resolve: M = mSource,
): ThreadLifecyclePresentation | null {
  // The usage-limit recovery card shows its own snooze with Wake now.
  if (
    effectiveSnoozed(thread, { now }) &&
    !threadLimitRecoveryOwnsSnooze(thread, Date.parse(now))
  ) {
    const { snoozedUntil } = thread;
    const time =
      snoozedUntil == null || isIndefiniteSnooze(snoozedUntil)
        ? null
        : snoozeWakeLabel(snoozedUntil, { now }, resolve);
    return {
      state: "snoozed",
      label:
        time === null
          ? resolve(msg({ context: "thread state" })`Snoozed`)
          : resolve(msg`Snoozed, ${{ time }} left`),
      actionLabel: resolve(msg("Wake now")),
      pendingLabel: resolve(msg("Waking...")),
      wokeAt: null,
    };
  }
  const settled = thread.settledOverride === "settled";
  if (settled) {
    return {
      state: "settled",
      label: resolve(msg({ context: "thread state" })`Settled`),
      actionLabel: resolve(msg({ context: "verb, thread action" })`Un-settle`),
      pendingLabel: resolve(msg("Un-settling...")),
      wokeAt: null,
    };
  }
  const wokeAt = threadWokeAt(thread, { now });
  if (
    !isThreadWokeUnseen({
      wokeAt,
      settled,
      lastVisitedAt: thread.lastVisitedAt,
      latestRunCompletedAt: thread.latestRun?.completedAt ?? null,
    })
  ) {
    return null;
  }
  return {
    state: "woke",
    label: resolve(msg("Woke from snooze")),
    actionLabel: resolve(msg("Dismiss")),
    pendingLabel: resolve(msg("Dismissing...")),
    wokeAt,
  };
}
