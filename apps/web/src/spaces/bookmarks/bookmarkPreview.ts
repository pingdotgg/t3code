import { createContext, useSyncExternalStore } from "react";
import type { SpaceBlockId, SpaceBookmarkPreviewResult } from "@t2code/contracts/spaces";

/** Asks the environment for a link's title and description; null when the call itself failed. */
export type SpaceBookmarkPreview = (url: string) => Promise<SpaceBookmarkPreviewResult | null>;

/** Absent where nothing may be fetched: older servers, viewers who cannot edit, shared pages. */
export const SpaceBookmarkPreviewContext = createContext<SpaceBookmarkPreview | undefined>(
  undefined,
);

const pending = new Map<SpaceBlockId, number>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function setBookmarkPending(id: SpaceBlockId, value: boolean) {
  const before = pending.get(id) ?? 0;
  const next = Math.max(0, before + (value ? 1 : -1));
  if (next === 0) pending.delete(id);
  else pending.set(id, next);
  if (before > 0 === next > 0) return;
  for (const listener of listeners) listener();
}

/** Whether a preview for block `id` is on its way. */
export function useBookmarkPending(id: SpaceBlockId) {
  return useSyncExternalStore(
    subscribe,
    () => pending.has(id),
    () => false,
  );
}
