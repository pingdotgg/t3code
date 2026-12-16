import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../../lib/storage";

export type CoordinatorBoardScope = "coordinator" | "project";

export interface StoredCoordinatorBinding {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

interface CoordinatorHubStoreState {
  coordinatorByProjectKey: Record<string, StoredCoordinatorBinding>;
  preferredProviderInstanceId: string | null;
  boardOpenByProjectKey: Record<string, boolean>;
  boardScopeByProjectKey: Record<string, CoordinatorBoardScope>;
  boardWidthPx: number;
  setProjectCoordinator: (projectKey: string, threadRef: ScopedThreadRef) => void;
  clearProjectCoordinator: (projectKey: string) => void;
  setPreferredProviderInstanceId: (instanceId: string | null) => void;
  setBoardOpen: (projectKey: string, open: boolean) => void;
  setBoardScope: (projectKey: string, scope: CoordinatorBoardScope) => void;
  setBoardWidthPx: (widthPx: number) => void;
}

const COORDINATOR_HUB_STORAGE_KEY = "t3code:coordinator-hub:v1";
export const DEFAULT_COORDINATOR_BOARD_WIDTH_PX = 420;
const MIN_BOARD_WIDTH_PX = 320;
const MAX_BOARD_WIDTH_PX = 820;

export function clampCoordinatorBoardWidth(widthPx: number): number {
  if (!Number.isFinite(widthPx)) return DEFAULT_COORDINATOR_BOARD_WIDTH_PX;
  return Math.max(MIN_BOARD_WIDTH_PX, Math.min(MAX_BOARD_WIDTH_PX, Math.round(widthPx)));
}

export const useCoordinatorHubStore = create<CoordinatorHubStoreState>()(
  persist(
    (set) => ({
      coordinatorByProjectKey: {},
      preferredProviderInstanceId: null,
      boardOpenByProjectKey: {},
      boardScopeByProjectKey: {},
      boardWidthPx: DEFAULT_COORDINATOR_BOARD_WIDTH_PX,
      setProjectCoordinator: (projectKey, threadRef) =>
        set((state) => ({
          coordinatorByProjectKey: {
            ...state.coordinatorByProjectKey,
            [projectKey]: {
              environmentId: EnvironmentId.make(threadRef.environmentId),
              threadId: ThreadId.make(threadRef.threadId),
            },
          },
        })),
      clearProjectCoordinator: (projectKey) =>
        set((state) => {
          if (!(projectKey in state.coordinatorByProjectKey)) return state;
          const { [projectKey]: _removed, ...rest } = state.coordinatorByProjectKey;
          return { coordinatorByProjectKey: rest };
        }),
      setPreferredProviderInstanceId: (instanceId) =>
        set({ preferredProviderInstanceId: instanceId }),
      setBoardOpen: (projectKey, open) =>
        set((state) => ({
          boardOpenByProjectKey: {
            ...state.boardOpenByProjectKey,
            [projectKey]: open,
          },
        })),
      setBoardScope: (projectKey, scope) =>
        set((state) => ({
          boardScopeByProjectKey: {
            ...state.boardScopeByProjectKey,
            [projectKey]: scope,
          },
        })),
      setBoardWidthPx: (widthPx) => set({ boardWidthPx: clampCoordinatorBoardWidth(widthPx) }),
    }),
    {
      name: COORDINATOR_HUB_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
    },
  ),
);
