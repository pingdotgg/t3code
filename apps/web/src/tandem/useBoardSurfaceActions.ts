import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { useStableCallback } from "../hooks/useStableCallback";
import { useRightPanelStore } from "../rightPanelStore";

/** The project board surface's toggle and add actions for the right panel. */
export function useBoardSurfaceActions(
  activeThreadRef: ScopedThreadRef | null,
  activeProject: EnvironmentProject | null,
) {
  const toggleBoard = () => {
    if (activeThreadRef && activeProject) {
      useRightPanelStore.getState().toggle(activeThreadRef, "board");
    }
  };
  const addBoardSurface = () => {
    if (!activeThreadRef || !activeProject) return;
    useRightPanelStore.getState().open(activeThreadRef, "board");
  };
  return { toggleBoard, addBoardSurfaceStable: useStableCallback(addBoardSurface) };
}
