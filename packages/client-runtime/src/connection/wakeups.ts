import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";

import type { AppStateSource } from "../rpc/backgroundActivity.ts";

export type ConnectionWakeup =
  | "application-active"
  | "application-active-probe"
  | "application-active-long"
  | "application-focused"
  | "credentials-changed"
  | "network-changed";

export const DEFAULT_LONG_BACKGROUND_THRESHOLD_MS = 10_000;

export type ApplicationActiveWakeup = Extract<
  ConnectionWakeup,
  "application-active" | "application-active-probe" | "application-active-long"
>;

export type MeasuredApplicationActiveWakeup = Extract<
  ConnectionWakeup,
  "application-active-probe" | "application-active-long"
>;

export interface ClassifyApplicationActiveWakeupOptions<
  Short extends "application-active" | "application-active-probe" =
    | "application-active"
    | "application-active-probe",
> {
  readonly longBackgroundThresholdMs?: number;
  readonly shortWakeup?: Short;
}

export function classifyApplicationActiveWakeup(
  backgroundMs: number,
  options?: {
    readonly longBackgroundThresholdMs?: number;
    readonly shortWakeup?: "application-active-probe";
  },
): MeasuredApplicationActiveWakeup;
export function classifyApplicationActiveWakeup(
  backgroundMs: number | null,
  options?: ClassifyApplicationActiveWakeupOptions,
): ApplicationActiveWakeup;
export function classifyApplicationActiveWakeup(
  backgroundMs: number | null,
  options?: ClassifyApplicationActiveWakeupOptions,
): ApplicationActiveWakeup {
  const shortWakeup = options?.shortWakeup ?? "application-active-probe";
  if (backgroundMs === null) {
    return "application-active";
  }
  if (!Number.isFinite(backgroundMs) || backgroundMs < 0) {
    return shortWakeup;
  }
  const thresholdMs = options?.longBackgroundThresholdMs ?? DEFAULT_LONG_BACKGROUND_THRESHOLD_MS;
  return backgroundMs >= thresholdMs ? "application-active-long" : shortWakeup;
}

function isApplicationActiveWakeup(reason: ConnectionWakeup): boolean {
  return (
    reason === "application-active" ||
    reason === "application-active-probe" ||
    reason === "application-active-long"
  );
}

export function resetsRetryBackoff(reason: ConnectionWakeup): boolean {
  return isApplicationActiveWakeup(reason) || reason === "network-changed";
}

// A live socket relies on probe confirmation instead of tearing down healthy streams on wakeup;
// a socket that fails its probe is replaced, which resubscribes.
export function shouldResubscribeAfterWakeup(_reason: ConnectionWakeup): boolean {
  return false;
}

// A brief app switch (the mobile probe) does not justify listing the whole account again.
export function shouldRelistAccountAfterWakeup(reason: ConnectionWakeup): boolean {
  return (
    reason === "application-active" ||
    reason === "application-active-long" ||
    reason === "application-focused"
  );
}

// Focus fires on every window switch; any wakeup would arm a running probe's silent-socket check.
export function reachesConnectionSupervisor(reason: ConnectionWakeup): boolean {
  return reason !== "application-focused";
}

export class ConnectionWakeups extends Context.Service<
  ConnectionWakeups,
  {
    readonly changes: Stream.Stream<ConnectionWakeup>;
    /** Absent on web and desktop, which count as open for as long as they run. */
    readonly appState?: AppStateSource;
  }
>()("@t3tools/client-runtime/connection/wakeups/ConnectionWakeups") {}

const make = (service: ConnectionWakeups["Service"]) => ConnectionWakeups.of(service);

export const layer = (service: ConnectionWakeups["Service"]) =>
  Layer.succeed(ConnectionWakeups, make(service));
