import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { PastedKey } from "./PastedSecretChips";

type Keys = readonly PastedKey[];
const empty: Keys = [];
// Pending values must survive composer remounts but never enter persisted drafts or undo history.
const useKeys = create<ReadonlyMap<string, { draft: string; keys: Keys }>>(() => new Map());

export function usePendingKeyOwners() {
  return useKeys(useShallow((state) => new Set(state.keys())));
}

export function pendingKeyOwners() {
  return useKeys.getState().keys();
}

export function subscribePendingKeys(listener: () => void) {
  return useKeys.subscribe(listener);
}

export function getPendingKeys(owner: string) {
  return useKeys.getState().get(owner)?.keys ?? empty;
}

export function hasPendingKeys(owner: string) {
  return useKeys.getState().has(owner);
}

// Discarding a draft can leave a save in flight and a new key with the same numeric id.
export function isPendingKey(owner: string, key: PastedKey) {
  return useKeys.getState().get(owner)?.keys.includes(key) ?? false;
}

export function appendPendingKeys(current: Keys, incoming: readonly Omit<PastedKey, "id">[]): Keys {
  const firstId = (current.at(-1)?.id ?? 0) + 1;
  return [...current, ...incoming.map((key, index) => ({ ...key, id: firstId + index }))];
}

export function movePendingKeys(source: string, target: string) {
  const state = useKeys.getState();
  const entry = state.get(source);
  if (!entry || source === target) return false;
  const next = new Map(state);
  next.delete(source);
  next.set(target, {
    draft: target,
    keys: appendPendingKeys(state.get(target)?.keys ?? empty, entry.keys),
  });
  useKeys.setState(next, true);
  return true;
}

export function usePendingKeys(draft: string, owner: string) {
  const keys = useKeys((state) => state.get(owner)?.keys ?? empty);
  const update = (change: (current: Keys) => Keys, target = owner) => {
    useKeys.setState((state) => {
      const next = new Map(state);
      const updated = change(state.get(target)?.keys ?? empty);
      if (updated.length) next.set(target, { draft, keys: updated });
      else next.delete(target);
      return next;
    }, true);
  };
  return [keys, update] as const;
}

export function clearPendingKeysWhere(matches: (draft: string, owner: string) => boolean) {
  const state = useKeys.getState();
  if (state.size)
    useKeys.setState(
      new Map([...state].filter(([owner, entry]) => !matches(entry.draft, owner))),
      true,
    );
}
