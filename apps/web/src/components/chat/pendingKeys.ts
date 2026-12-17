import { create } from "zustand";
import type { PastedKey } from "./PastedSecretChips";

type Keys = readonly PastedKey[];
const empty: Keys = [];
// Pending values must survive composer remounts but never enter persisted drafts or undo history.
const useKeys = create<ReadonlyMap<string, { draft: string; keys: Keys }>>(() => new Map());

export function usePendingKeys(draft: string, owner: string) {
  const keys = useKeys((state) => state.get(owner)?.keys ?? empty);
  const update = (change: (current: Keys) => Keys) => {
    useKeys.setState((state) => {
      const next = new Map(state);
      const updated = change(state.get(owner)?.keys ?? empty);
      if (updated.length) next.set(owner, { draft, keys: updated });
      else next.delete(owner);
      return next;
    }, true);
  };
  return [keys, update] as const;
}

export function clearPendingKeysWhere(matches: (draft: string) => boolean) {
  const state = useKeys.getState();
  if (state.size)
    useKeys.setState(new Map([...state].filter(([, entry]) => !matches(entry.draft))), true);
}
