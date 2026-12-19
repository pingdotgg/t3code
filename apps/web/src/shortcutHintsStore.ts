import { create } from "zustand";

export const useShortcutHintsStore = create<{ visible: boolean }>(() => ({ visible: false }));

export function setShortcutHintsVisible(visible: boolean): void {
  useShortcutHintsStore.setState({ visible });
}

export function toggleShortcutHints(): void {
  setShortcutHintsVisible(!useShortcutHintsStore.getState().visible);
}
