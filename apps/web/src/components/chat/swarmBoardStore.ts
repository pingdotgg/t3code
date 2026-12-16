import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

export type SubagentsPanelMode = "subagents" | "swarm";

interface SwarmBoardModeState {
  readonly modeByThreadKey: Readonly<Record<string, SubagentsPanelMode>>;
  readonly setMode: (threadRef: ScopedThreadRef, mode: SubagentsPanelMode) => void;
}

export const useSwarmBoardModeStore = create<SwarmBoardModeState>((set) => ({
  modeByThreadKey: {},
  setMode: (threadRef, mode) =>
    set((state) => ({
      modeByThreadKey: {
        ...state.modeByThreadKey,
        [scopedThreadKey(threadRef)]: mode,
      },
    })),
}));
