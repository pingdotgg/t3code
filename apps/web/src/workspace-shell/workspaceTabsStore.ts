import { create } from "zustand";
import { persist } from "zustand/middleware";

export type WorkspaceTabKind = "agent" | "diff" | "files" | "terminal" | "preview";

export type WorkspaceTabPlacement = "full" | "split-right" | "bottom";

export interface WorkspaceTabSpec {
  readonly id: string;
  readonly kind: WorkspaceTabKind;
  readonly title: string;
  /** Present for kind === "agent" (server thread key) */
  readonly threadKey?: string;
  /** Present for kind === "agent" when the tab is a draft thread */
  readonly draftId?: string;
  readonly placement: WorkspaceTabPlacement;
}

interface WorkspaceTabLayout {
  readonly tabs: ReadonlyArray<WorkspaceTabSpec>;
  readonly activeTabId: string | null;
}

interface WorkspaceTabsState {
  readonly byWorkspaceKey: Record<string, WorkspaceTabLayout>;
  readonly draggingTabId: string | null;
  setDraggingTabId: (tabId: string | null) => void;
  ensureTab: (workspaceKey: string, tab: WorkspaceTabSpec, activate?: boolean) => void;
  activateTab: (workspaceKey: string, tabId: string) => void;
  closeTab: (workspaceKey: string, tabId: string) => void;
  reorderTabs: (workspaceKey: string, fromId: string, toId: string) => void;
  setTabPlacement: (
    workspaceKey: string,
    tabId: string,
    placement: WorkspaceTabPlacement,
  ) => void;
}

const EMPTY_LAYOUT: WorkspaceTabLayout = {
  tabs: [],
  activeTabId: null,
};

export const useWorkspaceTabsStore = create<WorkspaceTabsState>()(
  persist(
    (set) => ({
      byWorkspaceKey: {},
      draggingTabId: null,
      setDraggingTabId: (tabId) => set({ draggingTabId: tabId }),
      ensureTab: (workspaceKey, tab, activate = true) =>
        set((state) => {
          const current = state.byWorkspaceKey[workspaceKey] ?? EMPTY_LAYOUT;
          const exists = current.tabs.some((t) => t.id === tab.id);
          const nextTabs = exists ? current.tabs : [...current.tabs, tab];
          return {
            byWorkspaceKey: {
              ...state.byWorkspaceKey,
              [workspaceKey]: {
                tabs: nextTabs,
                activeTabId: activate ? tab.id : (current.activeTabId ?? tab.id),
              },
            },
          };
        }),
      activateTab: (workspaceKey, tabId) =>
        set((state) => {
          const current = state.byWorkspaceKey[workspaceKey] ?? EMPTY_LAYOUT;
          return {
            byWorkspaceKey: {
              ...state.byWorkspaceKey,
              [workspaceKey]: {
                ...current,
                activeTabId: tabId,
              },
            },
          };
        }),
      closeTab: (workspaceKey, tabId) =>
        set((state) => {
          const current = state.byWorkspaceKey[workspaceKey] ?? EMPTY_LAYOUT;
          const nextTabs = current.tabs.filter((t) => t.id !== tabId);
          const nextActive =
            current.activeTabId === tabId
              ? (nextTabs[nextTabs.length - 1]?.id ?? null)
              : current.activeTabId;
          return {
            byWorkspaceKey: {
              ...state.byWorkspaceKey,
              [workspaceKey]: {
                tabs: nextTabs,
                activeTabId: nextActive,
              },
            },
          };
        }),
      reorderTabs: (workspaceKey, fromId, toId) =>
        set((state) => {
          if (fromId === toId) return state;
          const current = state.byWorkspaceKey[workspaceKey] ?? EMPTY_LAYOUT;
          const fromIndex = current.tabs.findIndex((t) => t.id === fromId);
          const toIndex = current.tabs.findIndex((t) => t.id === toId);
          if (fromIndex === -1 || toIndex === -1) return state;
          const next = [...current.tabs];
          const [moved] = next.splice(fromIndex, 1);
          if (!moved) return state;
          next.splice(toIndex, 0, moved);
          return {
            byWorkspaceKey: {
              ...state.byWorkspaceKey,
              [workspaceKey]: {
                ...current,
                tabs: next,
              },
            },
          };
        }),
      setTabPlacement: (workspaceKey, tabId, placement) =>
        set((state) => {
          const current = state.byWorkspaceKey[workspaceKey] ?? EMPTY_LAYOUT;
          const nextTabs = current.tabs.map((t) =>
            t.id === tabId ? { ...t, placement } : t,
          );
          return {
            byWorkspaceKey: {
              ...state.byWorkspaceKey,
              [workspaceKey]: {
                ...current,
                tabs: nextTabs,
                activeTabId: tabId,
              },
            },
          };
        }),
    }),
    {
      name: "t3code:workspace-shell:tabs:v1",
      partialize: (state) => ({ byWorkspaceKey: state.byWorkspaceKey }),
    },
  ),
);
