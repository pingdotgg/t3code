import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { createMemoryStorage, resolveStorage } from "../lib/storage";
import { randomUUID } from "../lib/utils";
import type { ThreadRouteTarget } from "../threadRoutes";
import {
  appendColumn,
  type DropSide,
  EMPTY_LAYOUT,
  findPane,
  findPaneByTarget,
  insertPane,
  isSplit,
  paneCount,
  removePane,
  resizeColumns,
  resizeRows,
  type SplitLayout,
  setPaneTarget,
  splitSingle,
  swapActivePane,
} from "./splitLayout";

export type OpenAt =
  | { paneId: string; side: DropSide }
  | { single: ThreadRouteTarget; side: DropSide }
  | "append";

interface SplitViewState {
  layout: SplitLayout;
  /** Not persisted; cleared whenever the zoomed pane stops being the active one. */
  zoomedPaneId: string | null;
  toggleZoom: () => void;
  swapActive: () => void;
  openAt: (at: OpenAt, target: ThreadRouteTarget | null) => string | null;
  close: (paneId: string) => void;
  activate: (paneId: string) => void;
  syncActiveTarget: (target: ThreadRouteTarget) => void;
  setPaneTarget: (paneId: string, target: ThreadRouteTarget | null) => void;
  promotePane: (paneId: string, threadRef: ScopedThreadRef) => void;
  resizeColumns: (leftIndex: number, delta: number, min: number) => void;
  resizeRows: (columnId: string, upperIndex: number, delta: number, min: number) => void;
}

function withoutEmptyPanes(layout: SplitLayout): SplitLayout {
  const next = layout.columns
    .flatMap((column) => column.panes)
    .filter((pane) => pane.target === null)
    .reduce((current, pane) => removePane(current, pane.id), layout);
  return paneCount(next) < 2 ? EMPTY_LAYOUT : next;
}

export const useSplitViewStore = create<SplitViewState>()(
  persist(
    (set, get) => {
      const activate = (paneId: string) =>
        set(({ layout }) =>
          findPane(layout, paneId) ? { layout: { ...layout, activePaneId: paneId } } : {},
        );
      return {
        layout: EMPTY_LAYOUT,
        zoomedPaneId: null,
        toggleZoom: () =>
          set(({ layout, zoomedPaneId }) => ({
            zoomedPaneId: zoomedPaneId || !isSplit(layout) ? null : layout.activePaneId,
          })),
        swapActive: () => set(({ layout }) => ({ layout: swapActivePane(layout) })),
        activate,
        openAt: (at, target) => {
          const { layout } = get();
          const existing = target ? findPaneByTarget(layout, target) : null;
          if (existing) {
            activate(existing.id);
            return existing.id;
          }
          const id = randomUUID();
          const next =
            at === "append"
              ? appendColumn(layout, target, id)
              : "single" in at
                ? splitSingle(at.single, at.side, target, {
                    current: randomUUID(),
                    added: id,
                    columns: [randomUUID(), randomUUID()],
                  })
                : insertPane(layout, at, target, id);
          if (!next) return null;
          set({ layout: next });
          return id;
        },
        close: (paneId) =>
          set(({ layout }) => {
            const next = removePane(layout, paneId);
            return { layout: paneCount(next) < 2 ? EMPTY_LAYOUT : next };
          }),
        syncActiveTarget: (target) =>
          set(({ layout }) => {
            const active = layout.activePaneId ? findPane(layout, layout.activePaneId) : null;
            if (!active?.pane.target) return {};
            const holder = findPaneByTarget(layout, target);
            if (holder) return { layout: { ...layout, activePaneId: holder.id } };
            return { layout: setPaneTarget(layout, active.pane.id, target) };
          }),
        setPaneTarget: (paneId, target) =>
          set(({ layout }) => ({ layout: setPaneTarget(layout, paneId, target) })),
        promotePane: (paneId, threadRef) =>
          set(({ layout }) => ({
            layout: setPaneTarget(layout, paneId, { kind: "server", threadRef }),
          })),
        resizeColumns: (leftIndex, delta, min) =>
          set(({ layout }) => ({ layout: resizeColumns(layout, leftIndex, delta, min) })),
        resizeRows: (columnId, upperIndex, delta, min) =>
          set(({ layout }) => ({ layout: resizeRows(layout, columnId, upperIndex, delta, min) })),
      };
    },
    {
      name: "t3code:split-view:v1",
      storage: createJSONStorage(() => {
        try {
          return resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);
        } catch {
          return createMemoryStorage();
        }
      }),
      version: 1,
      // An empty pane only lives until its new draft exists, so a reload must not keep it.
      partialize: ({ layout }) => ({ layout: withoutEmptyPanes(layout) }),
    },
  ),
);

useSplitViewStore.subscribe(({ layout, zoomedPaneId }) => {
  if (zoomedPaneId !== null && layout.activePaneId !== zoomedPaneId) {
    useSplitViewStore.setState({ zoomedPaneId: null });
  }
});
