import { create } from "zustand";

/** Scale the rail with its labels, leaving room for the macOS window controls at small sizes. */
export function hubRailWidth(interfaceFontSize: number) {
  return Math.max(72, 5 * interfaceFontSize);
}

interface HubRailSlotState {
  readonly slot: HTMLElement | null;
  readonly setSlot: (slot: HTMLElement | null) => void;
}

/** The rail's section list. The sidebar owns the thread data its badges need, so it renders into it. */
export const useHubRailSlot = create<HubRailSlotState>()((set) => ({
  slot: null,
  setSlot: (slot) => set({ slot }),
}));
