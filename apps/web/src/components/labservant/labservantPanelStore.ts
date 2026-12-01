import type { AnyRouter } from "@tanstack/react-router";
import { create } from "zustand";

import { resolveThreadRouteTarget } from "../../threadRoutes";
import type { LabServantSearch } from "./labservantPage.logic";

interface LabServantPanelState {
  /** Where the panel is; null until someone navigates, so it starts on the thread's own checkout. */
  readonly search: LabServantSearch | null;
  /** An Open LabServant waiting for the active chat to open its panel tab. */
  readonly openRequested: boolean;
  readonly navigate: (next: LabServantSearch) => void;
  readonly consumeOpenRequest: () => boolean;
}

export const useLabServantPanelStore = create<LabServantPanelState>()((set, get) => ({
  search: null,
  openRequested: false,
  navigate: (next) => set({ search: next }),
  consumeOpenRequest: () => {
    if (!get().openRequested) return false;
    set({ openRequested: false });
    return true;
  },
}));

/**
 * Shows LabServant in the active chat's side panel, at `search` when given. Away from a chat it
 * starts a new one first, as there is no LabServant without a chat beside it.
 */
export function openLabServant(router: AnyRouter, search?: LabServantSearch): void {
  useLabServantPanelStore.setState({
    openRequested: true,
    ...(search === undefined ? {} : { search }),
  });
  const params = router.state.matches.at(-1)?.params ?? {};
  if (resolveThreadRouteTarget(params) === null) void router.navigate({ to: "/" });
}
