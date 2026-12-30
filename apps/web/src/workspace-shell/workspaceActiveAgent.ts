import { create } from "zustand";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { DraftId } from "../composerDraftStore";
import { buildWorkspaceLayoutKey } from "./workspaceDockTransfer";

export interface ActiveWorkspaceAgentTarget {
  readonly panelId: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftId?: DraftId;
}

interface WorkspaceActiveAgentState {
  readonly activeAgentByWorktreeKey: Record<string, ActiveWorkspaceAgentTarget>;
  readonly layoutThreadKeysByLayoutKey: Record<string, ReadonlyArray<string>>;
  readonly layoutTerminalIdsByLayoutKey: Record<string, ReadonlyArray<string>>;
  setActiveAgent: (worktreeKey: string, target: ActiveWorkspaceAgentTarget) => void;
  updateActiveAgentTarget: (
    worktreeKey: string,
    panelId: string,
    next: { readonly threadId: ThreadId; readonly draftId?: DraftId },
  ) => void;
  clearActiveAgentIfPanel: (worktreeKey: string, panelId: string) => void;
  setLayoutThreadKeys: (layoutKey: string, threadKeys: ReadonlyArray<string>) => void;
  addLayoutThreadKey: (layoutKey: string, threadKey: string) => void;
  setLayoutTerminalIds: (layoutKey: string, terminalIds: ReadonlyArray<string>) => void;
  clearLayoutThreadKeys: (layoutKey: string) => void;
}

const DOCK_STORAGE_PREFIX = "t3code:workspace-shell:dockview:v1:";

function readSavedLayoutThreadKeysWithPresence(layoutKey: string): {
  readonly hasLayout: boolean;
  readonly keys: ReadonlyArray<string>;
} {
  if (typeof window === "undefined") return { hasLayout: false, keys: [] };
  try {
    const raw = window.localStorage.getItem(DOCK_STORAGE_PREFIX + layoutKey);
    if (!raw) return { hasLayout: false, keys: [] };
    const parsed = JSON.parse(raw) as {
      panels?: Record<
        string,
        {
          params?: {
            kind?: string;
            environmentId?: EnvironmentId;
            threadId?: ThreadId;
            draftId?: DraftId;
          };
        }
      >;
    };
    if (!parsed?.panels || typeof parsed.panels !== "object") {
      return { hasLayout: true, keys: [] };
    }
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const panel of Object.values(parsed.panels)) {
      const p = panel?.params;
      if (
        (p?.kind === "agent" || p?.kind === "side-chat") &&
        p.environmentId &&
        p.threadId &&
        !p.draftId
      ) {
        const key = scopedThreadKey(scopeThreadRef(p.environmentId, p.threadId));
        if (!seen.has(key)) {
          seen.add(key);
          keys.push(key);
        }
      }
    }
    return { hasLayout: true, keys };
  } catch {
    return { hasLayout: false, keys: [] };
  }
}

export function readSavedLayoutThreadKeys(layoutKey: string): ReadonlyArray<string> {
  return readSavedLayoutThreadKeysWithPresence(layoutKey).keys;
}

export function readSavedLayoutTerminalIds(layoutKey: string): ReadonlyArray<string> {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(DOCK_STORAGE_PREFIX + layoutKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as {
      panels?: Record<
        string,
        {
          id?: string;
          params?: {
            kind?: string;
            terminalId?: string;
          };
        }
      >;
    };
    if (!parsed?.panels || typeof parsed.panels !== "object") return [];
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const [panelId, panel] of Object.entries(parsed.panels)) {
      const p = panel?.params;
      if (p?.kind === "terminal") {
        const termId = p.terminalId ?? `term-${panel.id ?? panelId}`;
        if (!seen.has(termId)) {
          seen.add(termId);
          ids.push(termId);
        }
      }
    }
    return ids;
  } catch {
    return [];
  }
}

export function resolveSubWorkspaceTerminalIds(
  worktreeKey: string,
  subId: string | null,
  liveMap: Record<string, ReadonlyArray<string>>,
): ReadonlyArray<string> {
  const layoutKey = buildWorkspaceLayoutKey(worktreeKey, subId);
  const live = liveMap[layoutKey];
  if (live !== undefined) return live;
  return readSavedLayoutTerminalIds(layoutKey);
}

export function resolveSubWorkspaceLayoutThreadKeys(
  worktreeKey: string,
  subId: string | null,
  liveMap: Record<string, ReadonlyArray<string>>,
): { readonly hasLayout: boolean; readonly keys: ReadonlyArray<string> } {
  const layoutKey = buildWorkspaceLayoutKey(worktreeKey, subId);
  const live = liveMap[layoutKey];
  if (live !== undefined) return { hasLayout: true, keys: live };
  return readSavedLayoutThreadKeysWithPresence(layoutKey);
}

export function resolveSubWorkspaceThreadKeys(
  worktreeKey: string,
  subId: string | null,
  liveMap: Record<string, ReadonlyArray<string>>,
): ReadonlyArray<string> {
  return resolveSubWorkspaceLayoutThreadKeys(worktreeKey, subId, liveMap).keys;
}

export function resolveActiveAgentComposerTarget(
  activeAgent: ActiveWorkspaceAgentTarget | undefined,
  fallback: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly draftId?: DraftId;
  },
): {
  readonly threadRef: ScopedThreadRef;
  readonly draftId?: DraftId;
  readonly composerDraftTarget: DraftId | ScopedThreadRef;
} {
  if (activeAgent) {
    const threadRef = scopeThreadRef(activeAgent.environmentId, activeAgent.threadId);
    return {
      threadRef,
      ...(activeAgent.draftId ? { draftId: activeAgent.draftId } : {}),
      composerDraftTarget: activeAgent.draftId ?? threadRef,
    };
  }
  const threadRef = scopeThreadRef(fallback.environmentId, fallback.threadId);
  return {
    threadRef,
    ...(fallback.draftId ? { draftId: fallback.draftId } : {}),
    composerDraftTarget: fallback.draftId ?? threadRef,
  };
}

function sameStringArray(a: ReadonlyArray<string> | undefined, b: ReadonlyArray<string>): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const pendingFocusByLayoutKey = new Map<
  string,
  { readonly threadId: ThreadId; readonly title: string }
>();

let activeFocusHandler: {
  readonly layoutKey: string;
  readonly focus: (threadId: ThreadId, title: string) => void;
} | null = null;

export function registerActiveDockFocusHandler(
  layoutKey: string,
  focus: (threadId: ThreadId, title: string) => void,
): () => void {
  const entry = { layoutKey, focus };
  activeFocusHandler = entry;
  return () => {
    if (activeFocusHandler === entry) {
      activeFocusHandler = null;
    }
  };
}

export function requestFocusAgentThread(
  worktreeKey: string,
  subId: string | null,
  threadId: ThreadId,
  title: string,
): void {
  const layoutKey = buildWorkspaceLayoutKey(worktreeKey, subId);
  if (activeFocusHandler?.layoutKey === layoutKey) {
    activeFocusHandler.focus(threadId, title);
    return;
  }
  pendingFocusByLayoutKey.set(layoutKey, { threadId, title });
}

export function consumePendingFocusAgentThread(
  layoutKey: string,
): { readonly threadId: ThreadId; readonly title: string } | null {
  const pending = pendingFocusByLayoutKey.get(layoutKey) ?? null;
  if (pending) {
    pendingFocusByLayoutKey.delete(layoutKey);
  }
  return pending;
}

export const useWorkspaceActiveAgentStore = create<WorkspaceActiveAgentState>((set) => ({
  activeAgentByWorktreeKey: {},
  layoutThreadKeysByLayoutKey: {},
  layoutTerminalIdsByLayoutKey: {},
  setActiveAgent: (worktreeKey, target) =>
    set((state) => {
      const prev = state.activeAgentByWorktreeKey[worktreeKey];
      if (
        prev &&
        prev.panelId === target.panelId &&
        prev.environmentId === target.environmentId &&
        prev.threadId === target.threadId &&
        prev.draftId === target.draftId
      ) {
        return state;
      }
      return {
        activeAgentByWorktreeKey: {
          ...state.activeAgentByWorktreeKey,
          [worktreeKey]: target,
        },
      };
    }),
  updateActiveAgentTarget: (worktreeKey, panelId, next) =>
    set((state) => {
      const prev = state.activeAgentByWorktreeKey[worktreeKey];
      if (!prev || prev.panelId !== panelId) return state;
      if (prev.threadId === next.threadId && prev.draftId === next.draftId) return state;
      return {
        activeAgentByWorktreeKey: {
          ...state.activeAgentByWorktreeKey,
          [worktreeKey]: {
            panelId: prev.panelId,
            environmentId: prev.environmentId,
            threadId: next.threadId,
            ...(next.draftId ? { draftId: next.draftId } : {}),
          },
        },
      };
    }),
  clearActiveAgentIfPanel: (worktreeKey, panelId) =>
    set((state) => {
      const prev = state.activeAgentByWorktreeKey[worktreeKey];
      if (!prev || prev.panelId !== panelId) return state;
      const next = { ...state.activeAgentByWorktreeKey };
      delete next[worktreeKey];
      return { activeAgentByWorktreeKey: next };
    }),
  setLayoutThreadKeys: (layoutKey, threadKeys) =>
    set((state) => {
      if (sameStringArray(state.layoutThreadKeysByLayoutKey[layoutKey], threadKeys)) {
        return state;
      }
      return {
        layoutThreadKeysByLayoutKey: {
          ...state.layoutThreadKeysByLayoutKey,
          [layoutKey]: threadKeys,
        },
      };
    }),
  addLayoutThreadKey: (layoutKey, threadKey) =>
    set((state) => {
      const existing = state.layoutThreadKeysByLayoutKey[layoutKey];
      const base = existing ?? readSavedLayoutThreadKeys(layoutKey);
      if (base.includes(threadKey)) {
        if (existing !== undefined) return state;
        return {
          layoutThreadKeysByLayoutKey: {
            ...state.layoutThreadKeysByLayoutKey,
            [layoutKey]: base,
          },
        };
      }
      return {
        layoutThreadKeysByLayoutKey: {
          ...state.layoutThreadKeysByLayoutKey,
          [layoutKey]: [...base, threadKey],
        },
      };
    }),
  setLayoutTerminalIds: (layoutKey, terminalIds) =>
    set((state) => {
      if (sameStringArray(state.layoutTerminalIdsByLayoutKey[layoutKey], terminalIds)) {
        return state;
      }
      return {
        layoutTerminalIdsByLayoutKey: {
          ...state.layoutTerminalIdsByLayoutKey,
          [layoutKey]: terminalIds,
        },
      };
    }),
  clearLayoutThreadKeys: (layoutKey) =>
    set((state) => {
      const hasThreads = layoutKey in state.layoutThreadKeysByLayoutKey;
      const hasTerminals = layoutKey in state.layoutTerminalIdsByLayoutKey;
      if (!hasThreads && !hasTerminals) return state;
      const nextThreads = { ...state.layoutThreadKeysByLayoutKey };
      delete nextThreads[layoutKey];
      const nextTerminals = { ...state.layoutTerminalIdsByLayoutKey };
      delete nextTerminals[layoutKey];
      return {
        layoutThreadKeysByLayoutKey: nextThreads,
        layoutTerminalIdsByLayoutKey: nextTerminals,
      };
    }),
}));
