import { create } from "zustand";

import { useClientSettings } from "./useSettings";

type WordWrapView = "diff" | "file" | "pull-request";

// Session-only, so a view's wrap button survives leaving it and a reload returns to the setting.
const useWordWrapStore = create<Partial<Record<WordWrapView, boolean>>>()(() => ({}));

/** A view's own wrap choice; it follows the word wrap setting until the view's button is used. */
export function useWordWrap(view: WordWrapView) {
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const wordWrap = useWordWrapStore((state) => state[view]) ?? defaultWordWrap;
  const setWordWrap = (next: boolean) => useWordWrapStore.setState({ [view]: next });
  return [wordWrap, setWordWrap] as const;
}
