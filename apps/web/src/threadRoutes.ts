import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import type { DraftId } from "./composerDraftStore";

export type ThreadRouteTarget =
  | {
      kind: "server";
      threadRef: ScopedThreadRef;
    }
  | {
      kind: "draft";
      draftId: DraftId;
    };

type DraftThreadRouteState = {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  promotedTo?: ScopedThreadRef | null;
};

export type ThreadRouteRenderState = "loading" | "ready" | "missing" | "unreachable" | "failed";

export function isThreadRouteSnapshotAuthoritative(
  status: EnvironmentShellStatus | null | undefined,
): boolean {
  return status === "live";
}

/** What is known of a shown thread right now. Saved copies prove nothing: they can predate an archive. */
export type ThreadArchiveEvidence = "active" | "archived" | "unknown";

export function resolveThreadArchiveEvidence(input: {
  bootstrapComplete: boolean;
  serverThreadShell: { readonly archivedAt: string | null } | null;
  unlistedThreadDetail: EnvironmentThreadState;
}): ThreadArchiveEvidence {
  if (input.serverThreadShell !== null) {
    return input.bootstrapComplete && input.serverThreadShell.archivedAt === null
      ? "active"
      : "unknown";
  }
  // Lists leave some active threads out, so a live conversation counts as much as a live row.
  const thread = Option.getOrUndefined(input.unlistedThreadDetail.data)?.thread;
  if (
    input.unlistedThreadDetail.status !== "live" ||
    // A reopened conversation is what this client last saw until its subscription catches up.
    input.unlistedThreadDetail.retained === true ||
    thread == null ||
    thread.deletedAt !== null
  ) {
    return "unknown";
  }
  return thread.archivedAt === null ? "active" : "archived";
}

export function resolveThreadRouteRenderState(input: {
  bootstrapComplete: boolean;
  serverThreadExists: boolean;
  serverThreadDeleted: boolean;
  unlistedThreadDetail: EnvironmentThreadState;
  draftThreadExists: boolean;
  /**
   * An archived thread counts as gone: it was archived while this view showed it active, or the
   * view never shows archived threads. Otherwise a link to an archived thread opens it.
   */
  closeArchived: boolean;
  /** The app has no enabled connection to the thread's environment, so its shell never goes live. */
  environmentUnreachable?: boolean;
}): ThreadRouteRenderState {
  if (input.draftThreadExists || (input.serverThreadExists && !input.serverThreadDeleted)) {
    return "ready";
  }
  // Lists leave some threads out, archived ones among them, so a loaded conversation opens as a
  // listed thread does, whatever the list's sync state.
  const loaded = Option.getOrUndefined(input.unlistedThreadDetail.data)?.thread;
  if (
    !input.serverThreadExists &&
    input.unlistedThreadDetail.status !== "deleted" &&
    loaded?.deletedAt === null &&
    !(input.closeArchived && loaded.archivedAt !== null)
  ) {
    return "ready";
  }
  if (input.environmentUnreachable) {
    return "unreachable";
  }
  if (!input.bootstrapComplete) {
    return "loading";
  }
  if (
    input.serverThreadExists ||
    input.unlistedThreadDetail.status === "deleted" ||
    loaded !== undefined
  ) {
    return "missing";
  }
  // Shell membership can lag a new thread; its detail decides.
  return Option.isSome(input.unlistedThreadDetail.error) ? "failed" : "loading";
}

export function buildThreadRouteParams(ref: ScopedThreadRef): {
  environmentId: EnvironmentId;
  threadId: ThreadId;
} {
  return {
    environmentId: ref.environmentId,
    threadId: ref.threadId,
  };
}

/** The router keeps reserved characters encoded in location.pathname. */
export function isThreadRoutePathname(pathname: string, ref: ScopedThreadRef): boolean {
  const parts = pathname.replace(/\/$/, "").split("/");
  if (parts.length !== 3 || parts[0] !== "") return false;
  try {
    return (
      decodeURIComponent(parts[1]!) === ref.environmentId &&
      decodeURIComponent(parts[2]!) === ref.threadId
    );
  } catch {
    return false;
  }
}

export function buildDraftThreadRouteParams(draftId: DraftId): {
  draftId: DraftId;
} {
  return { draftId };
}

export function resolveThreadRouteRef(
  params: Partial<Record<"environmentId" | "threadId", string | undefined>>,
): ScopedThreadRef | null {
  if (!params.environmentId || !params.threadId) {
    return null;
  }

  return scopeThreadRef(params.environmentId as EnvironmentId, params.threadId as ThreadId);
}

export function resolveThreadRouteTarget(
  params: Partial<Record<"environmentId" | "threadId" | "draftId", string | undefined>>,
): ThreadRouteTarget | null {
  if (params.environmentId && params.threadId) {
    return {
      kind: "server",
      threadRef: scopeThreadRef(params.environmentId as EnvironmentId, params.threadId as ThreadId),
    };
  }

  if (!params.draftId) {
    return null;
  }

  return {
    kind: "draft",
    draftId: params.draftId as DraftId,
  };
}

export function resolveActiveThreadRouteRef(
  target: ThreadRouteTarget | null,
  draftThread: DraftThreadRouteState | null,
  promotedDraftRedirect: ScopedThreadRef | null = null,
): ScopedThreadRef | null {
  if (target?.kind === "server") {
    return target.threadRef;
  }
  if (target?.kind !== "draft") {
    return null;
  }
  return draftThread?.promotedTo ?? promotedDraftRedirect;
}
