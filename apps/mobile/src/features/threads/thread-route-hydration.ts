import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentThreadStatus,
  ThreadFamilyRead,
} from "@t3tools/client-runtime/state/threads";
import * as Option from "effect/Option";

export function threadRouteIsHydrating(input: {
  readonly isLoadingConnections: boolean;
  readonly environmentRegistered: boolean;
  readonly localCacheRead: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly shellStatus: EnvironmentShellStatus;
  readonly shellHasError: boolean;
  readonly detailStatus: EnvironmentThreadStatus;
  readonly detailHasError: boolean;
  /** The open thread's family read, which brings the row of a thread the shell left out. */
  readonly familyRead: ThreadFamilyRead;
}): boolean {
  if (input.detailStatus === "deleted" || input.shellHasError) {
    return false;
  }
  if (input.detailHasError) {
    // A failed read is no answer. Only a settled family read without the row says the thread is
    // gone; until then both reads run again and the route waits.
    return input.connectionState === "connected" && input.familyRead !== "settled";
  }
  if (input.isLoadingConnections) {
    return true;
  }
  if (!input.environmentRegistered) {
    return false;
  }
  if (!input.localCacheRead) {
    return true;
  }
  // Only a first attempt is worth waiting out; a reconnecting environment has already failed.
  if (
    input.connectionState === "available" ||
    input.connectionState === "offline" ||
    input.connectionState === "reconnecting" ||
    input.connectionState === "error"
  ) {
    return false;
  }
  return (
    input.connectionState === "connecting" ||
    input.shellStatus === "synchronizing" ||
    (input.connectionState === "connected" && input.shellStatus === "empty") ||
    input.detailStatus === "synchronizing" ||
    (input.connectionState === "connected" && input.detailStatus === "empty")
  );
}

/**
 * Replacing the route with a draft can't be undone, so only a thread this route already showed and
 * the environment then deleted gives up its route. A linked thread that never arrived keeps waiting.
 */
export function threadRouteOpensDraft(input: {
  readonly detailStatus: EnvironmentThreadStatus;
  readonly threadWasShown: boolean;
}): boolean {
  return input.detailStatus === "deleted" && input.threadWasShown;
}

/** Until its environment connects, a thread that hasn't arrived may still exist. */
export function threadRouteConnectionWait(input: {
  readonly environmentActive: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly detailStatus: EnvironmentThreadStatus;
}): "connecting" | "unreachable" | null {
  if (!input.environmentActive || input.detailStatus === "deleted") {
    return null;
  }
  switch (input.connectionState) {
    case "available":
    case "connecting":
      return "connecting";
    case "offline":
    case "reconnecting":
    case "error":
      return "unreachable";
    case "connected":
    case "unsupported":
      return null;
  }
}

export type ThreadUnavailableReason =
  | "missing"
  | "switched-off"
  | "unknown-environment"
  | "unsupported";

export function threadUnavailableReason(input: {
  readonly environmentRegistered: boolean;
  readonly environmentEnabled: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
}): ThreadUnavailableReason {
  if (!input.environmentRegistered) return "unknown-environment";
  if (!input.environmentEnabled) return "switched-off";
  return input.connectionState === "unsupported" ? "unsupported" : "missing";
}

/**
 * A thread keeps its sync error until the new connection resubscribes, so the first renders after
 * a reconnect still show the old connection's error. Only an error the live connection reported
 * counts.
 */
export function threadDetailErrorIsCurrent<E>(input: {
  readonly connectionState: EnvironmentConnectionPhase;
  readonly error: Option.Option<E>;
  readonly errorBeforeConnected: Option.Option<E>;
}): boolean {
  return (
    Option.isSome(input.error) &&
    !(input.connectionState === "connected" && input.error === input.errorBeforeConnected)
  );
}

/**
 * What the screen of a chat the workspace reopened by itself does while no shell row proves the
 * chat. Only its detail can say it was archived or deleted, and cached detail can predate an
 * unarchive on another client, so that closes the chat only when no synced read is coming. A chat
 * with a page the user opened on it or in it is left alone: closing would take that page along.
 */
export function reopenedThreadOutcome(input: {
  readonly alone: boolean;
  readonly isLoadingConnections: boolean;
  readonly environmentRegistered: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly detailStatus: EnvironmentThreadStatus;
  readonly detailHasError: boolean;
  readonly thread: {
    readonly archivedAt: string | null;
    readonly deletedAt: string | null;
  } | null;
}): "keep" | "wait" | "close" {
  const gone =
    input.thread === null
      ? input.detailStatus === "deleted"
      : input.thread.archivedAt !== null || input.thread.deletedAt !== null;
  if (!gone || !input.alone) return "keep";
  const synced = input.thread === null || input.detailStatus === "live";
  const syncComing =
    !input.detailHasError &&
    (input.isLoadingConnections ||
      (input.environmentRegistered &&
        (input.connectionState === "connecting" || input.connectionState === "connected")));
  return !synced && syncComing ? "wait" : "close";
}
