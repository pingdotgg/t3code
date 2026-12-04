import { create } from "zustand";

/** Width storage keys whose inline right panel is previewing a drag-to-close right now. */
const useClosePreviewStore = create<{ readonly keys: ReadonlySet<string> }>(() => ({
  keys: new Set(),
}));

export function useRightPanelClosePreview(widthStorageKey: string | null): boolean {
  return useClosePreviewStore(
    (state) => widthStorageKey !== null && state.keys.has(widthStorageKey),
  );
}

export function setRightPanelClosePreview(widthStorageKey: string, active: boolean) {
  useClosePreviewStore.setState((state) => {
    if (state.keys.has(widthStorageKey) === active) return state;
    const next = new Set(state.keys);
    if (active) next.add(widthStorageKey);
    else next.delete(widthStorageKey);
    return { keys: next };
  });
}
