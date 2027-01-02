import type {
  AcpRegistryDeleteSessionInput,
  AcpRegistryImportSessionInput,
  AcpRegistryImportSessionResult,
  AcpRegistryListSessionsInput,
  AcpRegistryListSessionsResult,
  AcpRegistrySession,
} from "@t3tools/contracts";
import { AcpRegistryOperationError } from "@t3tools/contracts";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { ProviderInstanceId } from "@t3tools/contracts";
import type { ServerProvider } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { errorDisplayMessage } from "./errors/index.ts";
import { formatRelativeTimeSentence, updatedAgo } from "./relativeTime.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./state/runtime.ts";

/** Whether an agent that AgentVela can't sign in to can still be signed out of. */
export const canSignOutOfAcpAgent = ({
  auth,
  driver,
  setup,
}: Pick<ServerProvider, "auth" | "driver" | "setup">): boolean =>
  driver === "acpRegistry" && auth.canLogout === true && setup?.canAuthenticate !== true;

export const canImportAcpSession = ({
  nativeSessions,
}: Pick<ServerProvider, "nativeSessions">): boolean =>
  nativeSessions?.canLoad === true || nativeSessions?.canResume === true;

/**
 * An imported session whose history copy failed is imported again to finish it, unless the agent
 * can only resume sessions and never has a history to copy.
 */
export const needsAcpSessionImport = (
  session: Pick<AcpRegistrySession, "importedThreadId" | "nativeHistoryPending">,
  { nativeSessions }: Pick<ServerProvider, "nativeSessions">,
): boolean =>
  session.importedThreadId === null ||
  (session.nativeHistoryPending === true && nativeSessions?.canLoad !== false);

/** What a list row says about a session. */
export function acpSessionText(
  { sessionId, title, updatedAt }: AcpRegistrySession,
  resolve: MFunctionType = mFallback,
): { readonly name: string; readonly line: string } {
  return {
    name: title?.trim() || resolve(msg("Untitled session")),
    line:
      (updatedAt === null ? "" : formatRelativeTimeSentence(updatedAt, updatedAgo, resolve)) ||
      sessionId,
  };
}

/** Why a session command failed, or null when it didn't. */
export function acpSessionFailure(
  result: AtomCommandResult<unknown, unknown>,
  resolve: MFunctionType = mFallback,
): string | null {
  if (result._tag === "Success") return null;
  if (isAtomCommandInterrupted(result)) {
    return resolve(msg("The connection dropped before this finished."));
  }
  const error = squashAtomCommandFailure(result);
  return error instanceof Error
    ? (errorDisplayMessage(error, resolve) ?? error.message)
    : resolve(msg("The ACP operation failed."));
}

/** An agent can move a session to a later page while the pages load. */
const appendSessions = (
  shown: ReadonlyArray<AcpRegistrySession>,
  next: ReadonlyArray<AcpRegistrySession>,
): ReadonlyArray<AcpRegistrySession> => {
  const ids = new Set(shown.map(({ sessionId }) => sessionId));
  return [...shown, ...next.filter(({ sessionId }) => !ids.has(sessionId))];
};

export interface AcpSessionListState {
  readonly sessions: ReadonlyArray<AcpRegistrySession>;
  readonly nextCursor: string | null;
  readonly loaded: boolean;
  readonly loading: boolean;
  /** Why the last listing failed. */
  readonly failure: AtomCommandResult<unknown, unknown> | null;
  readonly importingId: string | null;
  readonly deletingId: string | null;
}

export const EMPTY_ACP_SESSION_LIST: AcpSessionListState = {
  sessions: [],
  nextCursor: null,
  loaded: false,
  loading: false,
  failure: null,
  importingId: null,
  deletingId: null,
};

type SessionOwnership = Pick<AcpRegistrySession, "importedThreadId" | "nativeHistoryPending">;

type Command<Input, Value> = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Promise<AtomCommandResult<Value, unknown>>;

const isAcpRegistryOperationError = Schema.is(AcpRegistryOperationError);

/** The sessions an agent keeps for one project. Another project needs a list of its own. */
export function createAcpSessionList(scope: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly projectId: ProjectId;
}) {
  const { environmentId, instanceId, projectId } = scope;
  let state = EMPTY_ACP_SESSION_LIST;
  const listeners = new Set<() => void>();
  const set = (patch: Partial<AcpSessionListState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  // A pending list can return a snapshot taken before a deletion or import completed.
  let duringLoad: {
    readonly deleted: Set<string>;
    readonly owned: Map<string, SessionOwnership>;
    cleared: boolean;
  } | null = null;
  const recordOwnership = (sessionId: string, ownership: SessionOwnership) => {
    duringLoad?.owned.set(sessionId, ownership);
    set({
      sessions: state.sessions.map((session) =>
        session.sessionId === sessionId ? { ...session, ...ownership } : session,
      ),
    });
  };
  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    clear: () => {
      if (duringLoad !== null) duringLoad.cleared = true;
      set({ sessions: [], nextCursor: null });
    },
    /** Null when a list already runs. Without a cursor it starts over. */
    load: async (
      list: Command<AcpRegistryListSessionsInput, AcpRegistryListSessionsResult>,
      cursor?: string,
    ) => {
      if (state.loading) return null;
      const changes = {
        deleted: new Set<string>(),
        owned: new Map<string, SessionOwnership>(),
        cleared: false,
      };
      duringLoad = changes;
      set({ loading: true, failure: null });
      const result = await list({
        environmentId,
        input: { instanceId, projectId, ...(cursor === undefined ? {} : { cursor }) },
      });
      duringLoad = null;
      if (result._tag === "Failure") {
        set({ loading: false, failure: result });
        return result;
      }
      if (changes.cleared) {
        set({ loading: false });
        return result;
      }
      const listed = result.value.sessions
        .filter(({ sessionId }) => !changes.deleted.has(sessionId))
        .map((session) => ({ ...session, ...changes.owned.get(session.sessionId) }));
      set({
        loading: false,
        loaded: true,
        sessions: cursor === undefined ? listed : appendSessions(state.sessions, listed),
        nextCursor: result.value.nextCursor ?? result.value.longNextCursor ?? null,
      });
      return result;
    },
    /** Null when another import runs. */
    importSession: async (
      session: AcpRegistrySession,
      run: Command<AcpRegistryImportSessionInput, AcpRegistryImportSessionResult>,
    ) => {
      if (state.importingId !== null) return null;
      const { sessionId, title, updatedAt } = session;
      set({ importingId: sessionId });
      const result = await run({
        environmentId,
        input: { instanceId, projectId, sessionId, title, updatedAt },
      });
      set({ importingId: null });
      if (result._tag === "Success") {
        recordOwnership(sessionId, {
          importedThreadId: result.value.threadId,
          nativeHistoryPending: false,
        });
        return result;
      }
      const error = squashAtomCommandFailure(result);
      const threadId = isAcpRegistryOperationError(error) ? error.threadId : undefined;
      if (threadId !== undefined) {
        // The thread now owns the native session; only its history copy needs a retry.
        recordOwnership(sessionId, { importedThreadId: threadId, nativeHistoryPending: true });
      }
      return result;
    },
    /** Null when another deletion runs, or a thread owns the session. */
    deleteSession: async (
      { sessionId, importedThreadId }: AcpRegistrySession,
      run: Command<AcpRegistryDeleteSessionInput, unknown>,
    ) => {
      if (state.deletingId !== null || importedThreadId !== null) return null;
      set({ deletingId: sessionId });
      const result = await run({ environmentId, input: { instanceId, projectId, sessionId } });
      if (result._tag === "Success") duringLoad?.deleted.add(sessionId);
      set({
        deletingId: null,
        ...(result._tag === "Success"
          ? { sessions: state.sessions.filter((session) => session.sessionId !== sessionId) }
          : {}),
      });
      return result;
    },
  };
}
