import { create } from "zustand";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { ComposerThreadTarget } from "./composerDraftStore";

/** Compare both ids; scopedThreadKey can collide when ids contain colons. */
export function isSameFileDropTarget(a: ComposerThreadTarget, b: ComposerThreadTarget): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.environmentId === b.environmentId && a.threadId === b.threadId;
}

export interface SidebarPendingFileDrop {
  id: string;
  target: ComposerThreadTarget;
  files: File[];
}

interface SidebarPendingFileDropStoreState {
  pending: SidebarPendingFileDrop[];
  queuePendingFileDrop: (entry: Omit<SidebarPendingFileDrop, "id">) => string;
  clearPendingFileDrop: (id: string) => void;
  clearPendingFileDropsForThread: (threadRef: ScopedThreadRef) => void;
  consumePendingFileDrop: (target: ComposerThreadTarget) => File[] | null;
}

let nextPendingFileDropId = 0;

export const useSidebarPendingFileDropStore = create<SidebarPendingFileDropStoreState>()(
  (set, get) => ({
    pending: [],
    queuePendingFileDrop: (entry) => {
      const id = `sidebar-file-drop-${(nextPendingFileDropId += 1)}`;
      set((state) => ({ pending: [...state.pending, { ...entry, id }] }));
      return id;
    },
    clearPendingFileDrop: (id) => {
      set((state) => ({ pending: state.pending.filter((drop) => drop.id !== id) }));
    },
    clearPendingFileDropsForThread: (threadRef) => {
      set((state) => ({
        pending: state.pending.filter((drop) => !isSameFileDropTarget(drop.target, threadRef)),
      }));
    },
    consumePendingFileDrop: (target) => {
      const matches = get().pending.filter((drop) => isSameFileDropTarget(drop.target, target));
      if (matches.length === 0) {
        return null;
      }
      const matchedIds = new Set(matches.map((drop) => drop.id));
      set((state) => ({ pending: state.pending.filter((drop) => !matchedIds.has(drop.id)) }));
      return matches.flatMap((drop) => drop.files);
    },
  }),
);
