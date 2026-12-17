import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import type { ThreadInspectorTarget } from "./thread-inspector-navigation";

export function threadRouteIsHydrating(input: {
  readonly isLoadingConnections: boolean;
  readonly environmentRegistered: boolean;
  readonly localCacheRead: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly shellStatus: EnvironmentShellStatus;
  readonly shellHasError: boolean;
  readonly detailStatus: EnvironmentThreadStatus;
  readonly detailHasError: boolean;
}): boolean {
  if (input.detailStatus === "deleted" || input.shellHasError || input.detailHasError) {
    return false;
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
 * What a chat the workspace reopened by itself does while no shell row proves it. A removal the
 * shell applied, or its detail, says it is archived or deleted. Cached detail can predate an
 * unarchive elsewhere, so it closes the chat only when no synced read is coming. A chat with a
 * page the user opened on it or in it is left alone: closing would take that page along.
 */
export function reopenedThreadOutcome(input: {
  readonly alone: boolean;
  /** The shell applied the chat's removal in this session, after the app reopened it. */
  readonly removed: boolean;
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
  if (!input.alone) return "keep";
  if (input.removed) return "close";
  if (!gone) return "keep";
  const synced = input.thread === null || input.detailStatus === "live";
  const syncComing =
    !input.detailHasError &&
    (input.isLoadingConnections ||
      (input.environmentRegistered &&
        (input.connectionState === "connecting" || input.connectionState === "connected")));
  return !synced && syncComing ? "wait" : "close";
}

export type DeletedSideChatPresentation = "pushed" | "docked" | "maximized";

export interface ThreadRouteStackEntry {
  readonly name: string;
  readonly params?: object | undefined;
}

export type DeletedSideChatOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "dismiss" }
  | { readonly kind: "hide-docked" }
  | { readonly kind: "pop" }
  | {
      readonly kind: "replace-parent";
      readonly parent: {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
      };
    };

function firstParamValue(value: unknown): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.trim().length > 0 ? first : null;
}

function isParentThreadRoute(
  route: ThreadRouteStackEntry | undefined,
  parent: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
): boolean {
  if (route?.name !== "Thread") return false;
  const params = (route.params ?? {}) as {
    readonly environmentId?: unknown;
    readonly threadId?: unknown;
    readonly draft?: unknown;
  };
  if (params.draft !== undefined) return false;
  return (
    firstParamValue(params.environmentId) === String(parent.environmentId) &&
    firstParamValue(params.threadId) === String(parent.threadId)
  );
}

/**
 * Decides how an open side chat leaves the screen once its environment reports it deleted.
 * Non-deleted statuses keep the side chat open so canceled confirmations and failed RPCs never
 * navigate away.
 */
export function deletedSideChatRouteOutcome(input: {
  readonly isSideChat: boolean;
  readonly detailStatus: EnvironmentThreadStatus;
  readonly presentation: DeletedSideChatPresentation;
  readonly environmentId: EnvironmentId;
  readonly parentThreadId: ThreadId | null;
  readonly canGoBack: boolean;
  readonly routes?: ReadonlyArray<ThreadRouteStackEntry>;
  readonly index?: number;
}): DeletedSideChatOutcome {
  if (!input.isSideChat || input.detailStatus !== "deleted") {
    return { kind: "none" };
  }
  if (input.presentation === "maximized") {
    return { kind: "dismiss" };
  }
  if (input.presentation === "docked") {
    return { kind: "hide-docked" };
  }
  if (input.parentThreadId !== null) {
    const parent = {
      environmentId: input.environmentId,
      threadId: input.parentThreadId,
    };
    if (input.routes !== undefined && input.index !== undefined) {
      return isParentThreadRoute(input.routes[input.index - 1], parent)
        ? { kind: "pop" }
        : { kind: "replace-parent", parent };
    }
    return input.canGoBack ? { kind: "pop" } : { kind: "replace-parent", parent };
  }
  return input.canGoBack ? { kind: "pop" } : { kind: "none" };
}

export interface PreviewedSideChatShellState {
  readonly previewTargetType: ThreadInspectorTarget["type"] | null;
  readonly previewedSideChat: boolean;
  readonly hadSideChatShell: boolean;
  readonly previewedShellPresent: boolean;
  readonly removedByShell?: boolean;
  readonly parentShellPresent: boolean;
}

export function shouldClearPreviewedSideChatFromShell(input: PreviewedSideChatShellState): boolean {
  if (input.previewTargetType !== "thread") return false;
  const isKnownSideChat = input.hadSideChatShell || input.previewedSideChat;
  if (!isKnownSideChat) return false;
  if (input.removedByShell === true) return true;
  return input.hadSideChatShell && !input.previewedShellPresent && input.parentShellPresent;
}

export function shouldClearPreviewedSideChat(
  input: PreviewedSideChatShellState & {
    readonly previewedDetailStatus: EnvironmentThreadStatus;
  },
): boolean {
  if (input.previewTargetType !== "thread") return false;
  const isKnownSideChat = input.hadSideChatShell || input.previewedSideChat;
  if (!isKnownSideChat) return false;
  if (input.previewedDetailStatus === "deleted") return true;
  return shouldClearPreviewedSideChatFromShell(input);
}
