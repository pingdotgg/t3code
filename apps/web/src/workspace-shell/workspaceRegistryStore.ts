import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

export interface PersistedWorkspaceIssueLink {
  readonly tracker: string;
  readonly host: string;
  readonly scope: string;
  readonly key: string;
  readonly displayKey: string;
  readonly title: string;
  readonly url: string;
}

export interface PersistedSubWorkspace {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
}

export interface PersistedWorktreeEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly worktreePath: string;
  readonly branch: string;
  readonly name?: string;
  readonly linkedIssue?: PersistedWorkspaceIssueLink | null;
  readonly pendingInitialPrompt?: string;
  readonly createdAt: string;
}

interface WorkspaceRegistryState {
  readonly worktrees: Record<string, PersistedWorktreeEntry>;
  readonly removedKeys: Record<string, true>;
  readonly selectedWorkspaceKey: string | null;
  readonly projectOrder: ReadonlyArray<string>;
  readonly collapsedProjectKeys: Record<string, true>;
  readonly collapsedWorktreeKeys: Record<string, true>;
  readonly subWorkspacesByWorktreeKey: Record<string, ReadonlyArray<PersistedSubWorkspace>>;
  readonly activeSubWorkspaceByWorktreeKey: Record<string, string | null>;
  readonly threadOrderByWorktreeKey: Record<string, ReadonlyArray<string>>;
  registerWorktree: (entry: Omit<PersistedWorktreeEntry, "key" | "createdAt">) => string;
  consumePendingInitialPrompt: (key: string) => string | null;
  removeWorktreeEntry: (key: string) => void;
  setSelectedWorkspaceKey: (key: string | null) => void;
  reorderProjects: (orderedKeys: ReadonlyArray<string>) => void;
  toggleProjectCollapsed: (projectKey: string) => void;
  toggleWorktreeCollapsed: (worktreeKey: string) => void;
  addSubWorkspace: (worktreeKey: string, name: string) => string;
  renameSubWorkspace: (worktreeKey: string, subId: string, name: string) => void;
  removeSubWorkspace: (worktreeKey: string, subId: string) => void;
  reorderSubWorkspaces: (worktreeKey: string, orderedSubIds: ReadonlyArray<string>) => void;
  reorderStandaloneThreads: (worktreeKey: string, orderedThreadKeys: ReadonlyArray<string>) => void;
  setActiveSubWorkspace: (worktreeKey: string, subId: string | null) => void;
}

export function buildWorktreeRegistryKey(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  worktreePath: string,
): string {
  return `${environmentId}:${projectId}:${worktreePath}`;
}

function shortSubId(): string {
  return `sub-${Math.random().toString(36).slice(2, 8)}`;
}

export const useWorkspaceRegistryStore = create<WorkspaceRegistryState>()(
  persist(
    (set, get) => ({
      worktrees: {},
      removedKeys: {},
      selectedWorkspaceKey: null,
      projectOrder: [],
      collapsedProjectKeys: {},
      collapsedWorktreeKeys: {},
      subWorkspacesByWorktreeKey: {},
      activeSubWorkspaceByWorktreeKey: {},
      threadOrderByWorktreeKey: {},
      registerWorktree: (entry) => {
        const key = buildWorktreeRegistryKey(
          entry.environmentId,
          entry.projectId,
          entry.worktreePath,
        );
        set((state) => {
          const nextRemoved = { ...state.removedKeys };
          delete nextRemoved[key];
          return {
            worktrees: {
              ...state.worktrees,
              [key]: {
                ...entry,
                key,
                createdAt: new Date().toISOString(),
              },
            },
            removedKeys: nextRemoved,
            selectedWorkspaceKey: key,
          };
        });
        return key;
      },
      consumePendingInitialPrompt: (key) => {
        const entry = get().worktrees[key];
        const prompt = entry?.pendingInitialPrompt?.trim() || null;
        if (!entry || !entry.pendingInitialPrompt) {
          return prompt;
        }
        set((state) => {
          const current = state.worktrees[key];
          if (!current) return state;
          const { pendingInitialPrompt: _ignored, ...rest } = current;
          return {
            worktrees: {
              ...state.worktrees,
              [key]: rest,
            },
          };
        });
        return prompt;
      },
      removeWorktreeEntry: (key) =>
        set((state) => {
          const nextWorktrees = { ...state.worktrees };
          delete nextWorktrees[key];
          const nextSubs = { ...state.subWorkspacesByWorktreeKey };
          delete nextSubs[key];
          const nextActiveSubs = {
            ...state.activeSubWorkspaceByWorktreeKey,
          };
          delete nextActiveSubs[key];
          const nextCollapsedWorktrees = { ...state.collapsedWorktreeKeys };
          delete nextCollapsedWorktrees[key];
          const nextThreadOrder = { ...state.threadOrderByWorktreeKey };
          delete nextThreadOrder[key];
          return {
            worktrees: nextWorktrees,
            removedKeys: {
              ...state.removedKeys,
              [key]: true,
            },
            subWorkspacesByWorktreeKey: nextSubs,
            activeSubWorkspaceByWorktreeKey: nextActiveSubs,
            collapsedWorktreeKeys: nextCollapsedWorktrees,
            threadOrderByWorktreeKey: nextThreadOrder,
            selectedWorkspaceKey:
              state.selectedWorkspaceKey === key ? null : state.selectedWorkspaceKey,
          };
        }),
      setSelectedWorkspaceKey: (key) => set({ selectedWorkspaceKey: key }),
      reorderProjects: (orderedKeys) => set({ projectOrder: [...orderedKeys] }),
      toggleProjectCollapsed: (projectKey) =>
        set((state) => {
          const next = { ...state.collapsedProjectKeys };
          if (next[projectKey]) {
            delete next[projectKey];
          } else {
            next[projectKey] = true;
          }
          return { collapsedProjectKeys: next };
        }),
      toggleWorktreeCollapsed: (worktreeKey) =>
        set((state) => {
          const next = { ...state.collapsedWorktreeKeys };
          if (next[worktreeKey]) {
            delete next[worktreeKey];
          } else {
            next[worktreeKey] = true;
          }
          return { collapsedWorktreeKeys: next };
        }),
      addSubWorkspace: (worktreeKey, name) => {
        const id = shortSubId();
        const trimmed = name.trim() || "Sub-workspace";
        set((state) => {
          const existing = state.subWorkspacesByWorktreeKey?.[worktreeKey] ?? [];
          return {
            subWorkspacesByWorktreeKey: {
              ...state.subWorkspacesByWorktreeKey,
              [worktreeKey]: [
                ...existing,
                {
                  id,
                  name: trimmed,
                  createdAt: new Date().toISOString(),
                },
              ],
            },
            activeSubWorkspaceByWorktreeKey: {
              ...state.activeSubWorkspaceByWorktreeKey,
              [worktreeKey]: id,
            },
            selectedWorkspaceKey: worktreeKey,
          };
        });
        return id;
      },
      renameSubWorkspace: (worktreeKey, subId, name) => {
        const trimmed = name.trim();
        if (!trimmed) return;
        set((state) => {
          const existing = state.subWorkspacesByWorktreeKey?.[worktreeKey] ?? [];
          return {
            subWorkspacesByWorktreeKey: {
              ...state.subWorkspacesByWorktreeKey,
              [worktreeKey]: existing.map((item) =>
                item.id === subId ? { ...item, name: trimmed } : item,
              ),
            },
          };
        });
      },
      removeSubWorkspace: (worktreeKey, subId) => {
        set((state) => {
          const existing = state.subWorkspacesByWorktreeKey?.[worktreeKey] ?? [];
          const nextList = existing.filter((item) => item.id !== subId);
          const currentActive = state.activeSubWorkspaceByWorktreeKey?.[worktreeKey] ?? null;
          return {
            subWorkspacesByWorktreeKey: {
              ...state.subWorkspacesByWorktreeKey,
              [worktreeKey]: nextList,
            },
            activeSubWorkspaceByWorktreeKey: {
              ...state.activeSubWorkspaceByWorktreeKey,
              [worktreeKey]: currentActive === subId ? null : currentActive,
            },
          };
        });
      },
      reorderSubWorkspaces: (worktreeKey, orderedSubIds) =>
        set((state) => {
          const existing = state.subWorkspacesByWorktreeKey?.[worktreeKey] ?? [];
          if (existing.length <= 1) return state;
          const byId = new Map(existing.map((item) => [item.id, item]));
          const next: PersistedSubWorkspace[] = [];
          const seen = new Set<string>();
          for (const id of orderedSubIds) {
            const found = byId.get(id);
            if (found && !seen.has(id)) {
              seen.add(id);
              next.push(found);
            }
          }
          for (const item of existing) {
            if (!seen.has(item.id)) next.push(item);
          }
          return {
            subWorkspacesByWorktreeKey: {
              ...state.subWorkspacesByWorktreeKey,
              [worktreeKey]: next,
            },
          };
        }),
      reorderStandaloneThreads: (worktreeKey, orderedThreadKeys) =>
        set((state) => ({
          threadOrderByWorktreeKey: {
            ...state.threadOrderByWorktreeKey,
            [worktreeKey]: [...orderedThreadKeys],
          },
        })),
      setActiveSubWorkspace: (worktreeKey, subId) =>
        set((state) => ({
          activeSubWorkspaceByWorktreeKey: {
            ...state.activeSubWorkspaceByWorktreeKey,
            [worktreeKey]: subId,
          },
          selectedWorkspaceKey: worktreeKey,
        })),
    }),
    {
      name: "t3code:workspace-shell:registry:v1",
    },
  ),
);
