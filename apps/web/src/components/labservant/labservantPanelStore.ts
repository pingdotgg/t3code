import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { create } from "zustand";

import { resolveThreadRouteTarget } from "../../threadRoutes";
import type { LabServantSearch } from "./labservantPage.logic";

interface LabServantPanelState {
  readonly locations: ReadonlyMap<string, LabServantSearch>;
  /** An Open LabServant waiting for the active chat to open its panel tab. */
  readonly openRequest: { readonly search: LabServantSearch | undefined } | null;
  readonly navigate: (threadRef: ScopedThreadRef, next: LabServantSearch) => void;
  readonly consumeOpenRequest: (threadRef: ScopedThreadRef) => boolean;
}

export const useLabServantPanelStore = create<LabServantPanelState>()((set, get) => ({
  locations: new Map(),
  openRequest: null,
  navigate: (threadRef, next) =>
    set(({ locations }) => ({
      locations: new Map(locations).set(scopedThreadKey(threadRef), next),
    })),
  consumeOpenRequest: (threadRef) => {
    const request = get().openRequest;
    if (request === null) return false;
    set({ openRequest: null });
    if (request.search !== undefined) get().navigate(threadRef, request.search);
    return true;
  },
}));

/**
 * Shows LabServant in the active chat's side panel, at `search` when given. Away from a chat it
 * starts a new one first, as there is no LabServant without a chat beside it.
 */
export function openLabServant(router: AnyRouter, search?: LabServantSearch): void {
  useLabServantPanelStore.setState({ openRequest: { search } });
  const params = router.state.matches.at(-1)?.params ?? {};
  if (resolveThreadRouteTarget(params) === null) void router.navigate({ to: "/" });
}
