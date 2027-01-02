import { type M, mSource, msg } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "./connection/index.ts";
import type { EnvironmentThreadStatus } from "./state/threadState.ts";

export type ThreadContentPresentation =
  | { readonly kind: "ready" }
  | { readonly kind: "loading" }
  | {
      readonly kind: "unavailable";
      readonly title: string;
      readonly detail: string;
    };

// Shared so the thread screen's props keep their identity across renders.
export const THREAD_CONTENT_READY: ThreadContentPresentation = { kind: "ready" };
const THREAD_CONTENT_LOADING: ThreadContentPresentation = { kind: "loading" };

export function projectThreadContentPresentation(
  input: {
    readonly hasDetail: boolean;
    readonly detailError: string | null;
    readonly detailDeleted: boolean;
    readonly connectionState: EnvironmentConnectionPhase;
  },
  resolve: M = mSource,
): ThreadContentPresentation {
  if (input.hasDetail) {
    return THREAD_CONTENT_READY;
  }
  if (input.detailDeleted) {
    return {
      kind: "unavailable",
      title: resolve(msg("Thread unavailable")),
      detail: resolve(msg("This thread was deleted or is no longer available.")),
    };
  }
  if (input.detailError !== null) {
    return {
      kind: "unavailable",
      title: resolve(msg("Could not load conversation")),
      detail: input.detailError,
    };
  }
  if (
    input.connectionState === "connected" ||
    input.connectionState === "connecting" ||
    input.connectionState === "reconnecting"
  ) {
    return THREAD_CONTENT_LOADING;
  }
  return {
    kind: "unavailable",
    title: resolve(msg("Messages not cached")),
    detail: resolve(msg("Reconnect this environment to load the conversation.")),
  };
}

export function threadSyncStatusLabel(
  status: EnvironmentThreadStatus,
  presentation: ThreadContentPresentation["kind"],
  hasError: boolean,
  resolve: M = mSource,
): string | null {
  if (status !== "empty" && status !== "cached" && status !== "synchronizing") return null;
  if (presentation === "ready") {
    return hasError ? resolve(msg("Could not sync messages")) : resolve(msg("Syncing messages…"));
  }
  return presentation === "loading" ? resolve(msg("Loading messages…")) : null;
}

/** A connection still retrying on its own; short enough for the thread header subtitle. */
export function connectionRetryLabel(
  input: {
    readonly connectionError: string | null;
    readonly connectionState: EnvironmentConnectionPhase;
    readonly connectionAwaitingApproval?: boolean;
    readonly connectionExpectedOffline?: boolean;
  },
  resolve: M = mSource,
): string | null {
  if (input.connectionState === "reconnecting" && input.connectionAwaitingApproval) {
    return resolve(msg("Awaiting device approval"));
  }
  if (input.connectionState === "reconnecting" && input.connectionExpectedOffline) {
    return resolve(msg({ context: "connection status" })`Offline`);
  }
  if (input.connectionState !== "connecting" && input.connectionState !== "reconnecting") {
    return null;
  }
  return input.connectionError === null
    ? resolve(msg("Reconnecting…"))
    : resolve(msg("Retrying connection…"));
}

/** A connection that needs the user or the network back; the retrying ones read as `connectionRetryLabel`. */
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
