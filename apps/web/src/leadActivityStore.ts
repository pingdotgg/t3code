import { create } from "zustand";

/** Leads whose hidden work the user asked to see. For this visit only, so a lead opens clean. */
export const useLeadActivityStore = create<{
  readonly shown: ReadonlySet<string>;
  readonly setShown: (threadKey: string, shown: boolean) => void;
}>((set) => ({
  shown: new Set(),
  setShown: (threadKey, shown) =>
    set((state) => {
      if (state.shown.has(threadKey) === shown) return state;
      const next = new Set(state.shown);
      if (shown) next.add(threadKey);
      else next.delete(threadKey);
      return { shown: next };
    }),
}));
