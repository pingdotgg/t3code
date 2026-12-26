import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../lib/storage";
import type {
  CanvasCopy,
  CanvasPlacement,
  RemovedCanvasItems,
} from "@t3tools/client-runtime/preview/canvas-rows";

/**
 * How many threads keep the places their user moved canvas items to, and the comments they
 * resolved; the oldest go first.
 */
const REMEMBERED_LAYOUTS = 200;

interface ThreadViewStoreState {
  /** Only manual overrides are local. The original reply always comes from the thread. */
  readonly notesByThreadKey: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly editNote: (ref: ScopedThreadRef, rowId: string, text: string | null) => void;
  /**
   * Where the user moved each thread's canvas items, the latest last; the rest follow the
   * layout.
   */
  readonly movedByThreadKey: Readonly<Record<string, Readonly<Record<string, CanvasPlacement>>>>;
  /** The canvas comments its user resolved in each thread, by their first message's id. */
  readonly resolvedByThreadKey: Readonly<Record<string, Readonly<Record<string, true>>>>;
  /** The visuals its user took off each thread's canvas; the file and the chat keep them. */
  readonly removedByThreadKey: Readonly<Record<string, RemovedCanvasItems>>;
  /** The pages its user duplicated on each thread's canvas, oldest first. */
  readonly copiesByThreadKey: Readonly<Record<string, ReadonlyArray<CanvasCopy>>>;
  readonly moveItem: (ref: ScopedThreadRef, itemId: string, to: CanvasPlacement) => void;
  /** Moves items together, such as a selection dragged at once. */
  readonly moveItems: (ref: ScopedThreadRef, to: Readonly<Record<string, CanvasPlacement>>) => void;
  /** Puts every item back in its row. */
  readonly resetLayout: (ref: ScopedThreadRef) => void;
  readonly setCommentResolved: (ref: ScopedThreadRef, commentId: string, resolved: boolean) => void;
  readonly removeItems: (ref: ScopedThreadRef, items: RemovedCanvasItems) => void;
  /** Puts every removed item back on the canvas. */
  readonly restoreItems: (ref: ScopedThreadRef) => void;
  readonly addCopy: (ref: ScopedThreadRef, copy: CanvasCopy) => void;
  readonly removeThread: (ref: ScopedThreadRef) => void;
}

/** The thread moves to the newest place, and the oldest past the limit are dropped. */
function withMoved(
  movedByThreadKey: ThreadViewStoreState["movedByThreadKey"],
  threadKey: string,
  moved: Readonly<Record<string, CanvasPlacement>> | null,
): ThreadViewStoreState["movedByThreadKey"] {
  const { [threadKey]: _previous, ...rest } = movedByThreadKey;
  if (moved === null) return rest;
  const kept = Object.entries(rest).slice(-(REMEMBERED_LAYOUTS - 1));
  return { ...Object.fromEntries(kept), [threadKey]: moved };
}

/** As with moves: the thread goes last, and the oldest past the limit are dropped. */
function withResolved(
  resolvedByThreadKey: ThreadViewStoreState["resolvedByThreadKey"],
  threadKey: string,
  resolved: Readonly<Record<string, true>> | null,
): ThreadViewStoreState["resolvedByThreadKey"] {
  const { [threadKey]: _previous, ...rest } = resolvedByThreadKey;
  if (resolved === null || Object.keys(resolved).length === 0) return rest;
  const kept = Object.entries(rest).slice(-(REMEMBERED_LAYOUTS - 1));
  return { ...Object.fromEntries(kept), [threadKey]: resolved };
}

/** As with resolved comments: the thread goes last, and the oldest past the limit are dropped. */
function withRemoved(
  removedByThreadKey: ThreadViewStoreState["removedByThreadKey"],
  threadKey: string,
  removed: RemovedCanvasItems | null,
): ThreadViewStoreState["removedByThreadKey"] {
  const { [threadKey]: _previous, ...rest } = removedByThreadKey;
  if (removed === null || Object.keys(removed).length === 0) return rest;
  const kept = Object.entries(rest).slice(-(REMEMBERED_LAYOUTS - 1));
  return { ...Object.fromEntries(kept), [threadKey]: removed };
}

/** As with removals: the thread goes last, and the oldest past the limit are dropped. */
function withCopies(
  copiesByThreadKey: ThreadViewStoreState["copiesByThreadKey"],
  threadKey: string,
  copies: ReadonlyArray<CanvasCopy> | null,
): ThreadViewStoreState["copiesByThreadKey"] {
  const { [threadKey]: _previous, ...rest } = copiesByThreadKey;
  if (copies === null || copies.length === 0) return rest;
  const kept = Object.entries(rest).slice(-(REMEMBERED_LAYOUTS - 1));
  return { ...Object.fromEntries(kept), [threadKey]: copies };
}

/**
 * Device state: which view each thread was left in, how its canvas was arranged, and which of
 * its comments are resolved.
 */
export const useThreadViewStore = create<ThreadViewStoreState>()(
  persist(
    (set, get) => ({
      notesByThreadKey: {},
      editNote: (ref, rowId, text) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          const { [key]: old, ...others } = state.notesByThreadKey;
          const notes = { ...old };
          if (text?.trim()) notes[rowId] = text;
          else delete notes[rowId];
          if (!Object.keys(notes).length) return { notesByThreadKey: others };
          return {
            notesByThreadKey: {
              ...Object.fromEntries(Object.entries(others).slice(-(REMEMBERED_LAYOUTS - 1))),
              [key]: notes,
            },
          };
        }),
      movedByThreadKey: {},
      resolvedByThreadKey: {},
      removedByThreadKey: {},
      copiesByThreadKey: {},
      moveItem: (ref, itemId, to) => get().moveItems(ref, { [itemId]: to }),
      moveItems: (ref, to) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          // The last items moved come last, so they are drawn on top.
          const others = Object.entries(state.movedByThreadKey[key] ?? {}).filter(
            ([id]) => to[id] === undefined,
          );
          const moved = Object.entries(to).map(
            ([id, point]) =>
              [id, { ...point, x: Math.round(point.x), y: Math.round(point.y) }] as const,
          );
          return {
            movedByThreadKey: withMoved(
              state.movedByThreadKey,
              key,
              Object.fromEntries([...others, ...moved]),
            ),
          };
        }),
      setCommentResolved: (ref, commentId, resolved) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          const { [commentId]: _previous, ...others } = state.resolvedByThreadKey[key] ?? {};
          return {
            resolvedByThreadKey: withResolved(
              state.resolvedByThreadKey,
              key,
              resolved ? { ...others, [commentId]: true } : others,
            ),
          };
        }),
      removeItems: (ref, items) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          return {
            removedByThreadKey: withRemoved(state.removedByThreadKey, key, {
              ...state.removedByThreadKey[key],
              ...items,
            }),
          };
        }),
      addCopy: (ref, copy) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          const copies = state.copiesByThreadKey[key] ?? [];
          if (copies.some((known) => known.path === copy.path)) return {};
          return { copiesByThreadKey: withCopies(state.copiesByThreadKey, key, [...copies, copy]) };
        }),
      restoreItems: (ref) =>
        set((state) => ({
          removedByThreadKey: withRemoved(state.removedByThreadKey, scopedThreadKey(ref), null),
        })),
      resetLayout: (ref) =>
        set((state) => ({
          movedByThreadKey: withMoved(state.movedByThreadKey, scopedThreadKey(ref), null),
        })),
      removeThread: (ref) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          const { [key]: _discard, ...notesByThreadKey } = state.notesByThreadKey;
          return {
            notesByThreadKey,
            movedByThreadKey: withMoved(state.movedByThreadKey, key, null),
            resolvedByThreadKey: withResolved(state.resolvedByThreadKey, key, null),
            removedByThreadKey: withRemoved(state.removedByThreadKey, key, null),
            copiesByThreadKey: withCopies(state.copiesByThreadKey, key, null),
          };
        }),
    }),
    {
      name: "t3code:preview-canvas:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      version: 1,
      partialize: ({
        notesByThreadKey,
        movedByThreadKey,
        resolvedByThreadKey,
        removedByThreadKey,
        copiesByThreadKey,
      }) => ({
        notesByThreadKey,
        movedByThreadKey,
        resolvedByThreadKey,
        removedByThreadKey,
        copiesByThreadKey,
      }),
    },
  ),
);

const NO_MOVES: Readonly<Record<string, CanvasPlacement>> = {};

export function useMovedCanvasItems(
  ref: ScopedThreadRef | null | undefined,
): Readonly<Record<string, CanvasPlacement>> {
  return useThreadViewStore((state) =>
    ref ? (state.movedByThreadKey[scopedThreadKey(ref)] ?? NO_MOVES) : NO_MOVES,
  );
}

const NO_RESOLVED: Readonly<Record<string, true>> = {};

/** The thread's resolved canvas comments, by their first message's id. */
export function useResolvedCanvasComments(
  ref: ScopedThreadRef | null | undefined,
): Readonly<Record<string, true>> {
  return useThreadViewStore((state) =>
    ref ? (state.resolvedByThreadKey[scopedThreadKey(ref)] ?? NO_RESOLVED) : NO_RESOLVED,
  );
}

const NO_REMOVED: RemovedCanvasItems = {};

/** The visuals taken off the thread's canvas, each with the version it had then. */
export function useRemovedCanvasItems(ref: ScopedThreadRef | null | undefined): RemovedCanvasItems {
  return useThreadViewStore((state) =>
    ref ? (state.removedByThreadKey[scopedThreadKey(ref)] ?? NO_REMOVED) : NO_REMOVED,
  );
}

const NO_COPIES: ReadonlyArray<CanvasCopy> = [];

/** The pages duplicated on the thread's canvas. */
export function useCanvasCopies(
  ref: ScopedThreadRef | null | undefined,
): ReadonlyArray<CanvasCopy> {
  return useThreadViewStore((state) =>
    ref ? (state.copiesByThreadKey[scopedThreadKey(ref)] ?? NO_COPIES) : NO_COPIES,
  );
}
