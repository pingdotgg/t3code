import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProviderInstanceId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

// Kept free of app imports so connection teardown can clear it without an import cycle.

interface CodexCliSessionRecord {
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
