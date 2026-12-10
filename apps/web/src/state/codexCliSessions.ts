import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthTerminalReadScope,
  type EnvironmentId,
  type ProviderInstanceId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { create } from "zustand";

import { closingTerminalIds } from "../components/terminal/closingTerminals";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import {
  codexCliErrorMessage,
  nextCodexCliTerminalId,
  residualProcessesWarningMessage,
} from "../lib/codexCli.logic";
import { focusTerminal } from "../lib/terminalFocus";
import { randomUUID } from "../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { serverEnvironment } from "./server";
import { readEnvironmentScope } from "./session";
import { knownTerminalSessionsAtom } from "./terminalSessions";

export interface CodexCliSessionRecord {
  readonly terminalId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly phase: "starting" | "running";
}

interface CodexCliSessionsStoreState {
  sessionsByThreadKey: Record<string, Readonly<Record<string, CodexCliSessionRecord>>>;
  markStarting: (
    threadRef: ScopedThreadRef,
    terminalId: string,
    providerInstanceId: ProviderInstanceId,
  ) => void;
  markRunning: (threadRef: ScopedThreadRef, terminalId: string) => void;
  removeSession: (threadRef: ScopedThreadRef, terminalId: string) => void;
  clearEnvironment: (environmentId: EnvironmentId) => void;
}

const EMPTY_THREAD_SESSIONS: Readonly<Record<string, CodexCliSessionRecord>> = Object.freeze({});
const userClosedStartingKeys = new Set<string>();

function sessionActionKey(threadRef: ScopedThreadRef, terminalId: string): string {
  return `${scopedThreadKey(threadRef)}\0${terminalId}`;
}

export const useCodexCliSessionsStore = create<CodexCliSessionsStoreState>()((set) => ({
  sessionsByThreadKey: {},
  markStarting: (threadRef, terminalId, providerInstanceId) =>
    set((state) => {
      const threadKey = scopedThreadKey(threadRef);
      const current = state.sessionsByThreadKey[threadKey] ?? EMPTY_THREAD_SESSIONS;
      return {
        sessionsByThreadKey: {
          ...state.sessionsByThreadKey,
          [threadKey]: {
            ...current,
            [terminalId]: { terminalId, providerInstanceId, phase: "starting" },
          },
        },
      };
    }),
  markRunning: (threadRef, terminalId) =>
    set((state) => {
      const threadKey = scopedThreadKey(threadRef);
      const current = state.sessionsByThreadKey[threadKey];
      const existing = current?.[terminalId];
      if (!current || !existing || existing.phase === "running") return state;
      return {
        sessionsByThreadKey: {
          ...state.sessionsByThreadKey,
          [threadKey]: {
            ...current,
            [terminalId]: { ...existing, phase: "running" },
          },
        },
      };
    }),
  removeSession: (threadRef, terminalId) =>
    set((state) => {
      const threadKey = scopedThreadKey(threadRef);
      const current = state.sessionsByThreadKey[threadKey];
      if (!current || current[terminalId] === undefined) return state;
      const { [terminalId]: _removed, ...remaining } = current;
      if (Object.keys(remaining).length === 0) {
        const { [threadKey]: _removedThread, ...restThreads } = state.sessionsByThreadKey;
        return { sessionsByThreadKey: restThreads };
      }
      return {
        sessionsByThreadKey: {
          ...state.sessionsByThreadKey,
          [threadKey]: remaining,
        },
      };
    }),
  clearEnvironment: (environmentId) =>
    set((state) => {
      const prefix = `${environmentId}:`;
      let changed = false;
      const next: Record<string, Readonly<Record<string, CodexCliSessionRecord>>> = {};
      for (const [threadKey, sessions] of Object.entries(state.sessionsByThreadKey)) {
        if (threadKey.startsWith(prefix)) {
          changed = true;
        } else {
          next[threadKey] = sessions;
        }
      }
      return changed ? { sessionsByThreadKey: next } : state;
    }),
}));

export function selectThreadCodexCliSessions(
  sessionsByThreadKey: Record<string, Readonly<Record<string, CodexCliSessionRecord>>>,
  threadRef: ScopedThreadRef | null | undefined,
): Readonly<Record<string, CodexCliSessionRecord>> {
  if (!threadRef) return EMPTY_THREAD_SESSIONS;
  return sessionsByThreadKey[scopedThreadKey(threadRef)] ?? EMPTY_THREAD_SESSIONS;
}

export function trackedCodexCliTerminalIds(threadRef: ScopedThreadRef): ReadonlySet<string> {
  const sessions = selectThreadCodexCliSessions(
    useCodexCliSessionsStore.getState().sessionsByThreadKey,
    threadRef,
  );
  return new Set(Object.keys(sessions));
}

export interface LaunchCodexCliSessionInput {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly providerInstanceId: ProviderInstanceId;
  readonly knownTerminalIds?: ReadonlyArray<string> | null;
}

export function launchCodexCliSession(input: LaunchCodexCliSessionInput): {
  readonly terminalId: string;
} | null {
  const { threadRef, cwd, worktreePath, providerInstanceId } = input;
  const { environmentId, threadId } = threadRef;
  if (!appAtomRegistry.get(serverEnvironment.openCodexCli.permissionAtom(environmentId))) {
    return null;
  }

  // Reuse a tab that is already starting for the same provider instead of starting a second app server.
  const existingSessions = selectThreadCodexCliSessions(
    useCodexCliSessionsStore.getState().sessionsByThreadKey,
    threadRef,
  );
  const existingStarting = Object.values(existingSessions).find(
    (session) => session.phase === "starting" && session.providerInstanceId === providerInstanceId,
  );
  if (existingStarting !== undefined) {
    useTerminalUiStateStore
      .getState()
      .ensureTerminal(threadRef, existingStarting.terminalId, { open: true, active: true });
    return { terminalId: existingStarting.terminalId };
  }

  const canReadTerminals = readEnvironmentScope(environmentId, AuthTerminalReadScope);
  const knownIds =
    input.knownTerminalIds !== undefined
      ? input.knownTerminalIds
      : canReadTerminals
        ? (appAtomRegistry
            .get(knownTerminalSessionsAtom(environmentId, threadId))
            ?.map((session) => session.target.terminalId) ?? null)
        : null;
  const drawerTerminalIds = selectThreadTerminalUiState(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
    threadRef,
  ).terminalIds;
  const panelTerminalIds = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  ).surfaces.flatMap((surface) => (surface.kind === "terminal" ? surface.terminalIds : []));
  const usedIds = new Set([
    ...(knownIds ?? []),
    ...drawerTerminalIds,
    ...panelTerminalIds,
    ...closingTerminalIds(threadRef),
    ...Object.keys(existingSessions),
  ]);
  const canReuse = canReadTerminals && knownIds !== null;
  const terminalId = nextCodexCliTerminalId([...usedIds], canReuse ? undefined : randomUUID());

  userClosedStartingKeys.delete(sessionActionKey(threadRef, terminalId));
  useCodexCliSessionsStore.getState().markStarting(threadRef, terminalId, providerInstanceId);
  useTerminalUiStateStore.getState().newTerminal(threadRef, terminalId);

  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.openCodexCli,
    {
      environmentId,
      input: {
        threadId,
        terminalId,
        cwd,
        ...(worktreePath !== null ? { worktreePath } : {}),
        providerInstanceId,
      },
    },
    { reportFailure: false },
  ).then((result) => {
    const key = sessionActionKey(threadRef, terminalId);
    const closedByUser = userClosedStartingKeys.delete(key);
    if (result._tag === "Success") {
      if (closedByUser) return;
      useCodexCliSessionsStore.getState().markRunning(threadRef, terminalId);
      focusTerminal(threadRef, terminalId);
      return;
    }
    useCodexCliSessionsStore.getState().removeSession(threadRef, terminalId);
    useTerminalUiStateStore.getState().closeTerminal(threadRef, terminalId);
    if (!closedByUser && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not open Codex CLI")),
          description: codexCliErrorMessage(error, m),
        }),
      );
    }
  });

  return { terminalId };
}

export async function stopCodexCliSession(
  threadRef: ScopedThreadRef,
  terminalId: string,
): Promise<{ readonly stopped: boolean }> {
  const { environmentId, threadId } = threadRef;
  const sessions = selectThreadCodexCliSessions(
    useCodexCliSessionsStore.getState().sessionsByThreadKey,
    threadRef,
  );
  if (sessions[terminalId]?.phase === "starting") {
    userClosedStartingKeys.add(sessionActionKey(threadRef, terminalId));
  }
  useCodexCliSessionsStore.getState().removeSession(threadRef, terminalId);

  if (!appAtomRegistry.get(serverEnvironment.stopCodexCli.permissionAtom(environmentId))) {
    return { stopped: false };
  }

  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.stopCodexCli,
    {
      environmentId,
      input: { threadId, terminalId },
    },
    { reportFailure: false },
  );
  if (result._tag === "Success") {
    if (result.value.residualPids.length > 0) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Codex CLI stopped with remaining processes")),
          description: residualProcessesWarningMessage(result.value.residualPids.length, m),
        }),
      );
    }
    return { stopped: result.value.stopped };
  }
  return { stopped: false };
}
