import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import type { ThreadRouteTarget } from "../threadRoutes";

const MAX_COLUMNS = 5;
const MAX_ROWS = 5;
export const MAX_PANES = 10;

/** `target: null` is an empty pane waiting for the draft a "+ New" drop is creating. */
export interface SplitPane {
  readonly id: string;
  readonly target: ThreadRouteTarget | null;
  /** Fraction of its column's height. */
  readonly size: number;
}

export interface SplitColumn {
  readonly id: string;
  /** Fraction of the layout's width. */
  readonly size: number;
  readonly panes: readonly SplitPane[];
}

export interface SplitLayout {
  readonly columns: readonly SplitColumn[];
  readonly activePaneId: string | null;
}

export type DropSide = "left" | "right" | "top" | "bottom";

export const EMPTY_LAYOUT: SplitLayout = { columns: [], activePaneId: null };

export function paneCount(layout: SplitLayout): number {
  return layout.columns.reduce((count, column) => count + column.panes.length, 0);
}

export function isSplit(layout: SplitLayout): boolean {
  return paneCount(layout) >= 2;
}

export function targetKey(target: ThreadRouteTarget): string {
  return target.kind === "server" ? scopedThreadKey(target.threadRef) : `draft:${target.draftId}`;
}

export function findPane(
  layout: SplitLayout,
  paneId: string,
): { column: SplitColumn; pane: SplitPane } | null {
  for (const column of layout.columns) {
    const pane = column.panes.find((candidate) => candidate.id === paneId);
    if (pane) return { column, pane };
  }
  return null;
}

export function findPaneByTarget(layout: SplitLayout, target: ThreadRouteTarget): SplitPane | null {
  const key = targetKey(target);
  for (const column of layout.columns) {
    const pane = column.panes.find(
      (candidate) => candidate.target !== null && targetKey(candidate.target) === key,
    );
    if (pane) return pane;
  }
  return null;
}

export function canInsert(layout: SplitLayout, paneId: string, side: DropSide): boolean {
  const found = findPane(layout, paneId);
  if (!found || paneCount(layout) >= MAX_PANES) return false;
  return side === "left" || side === "right"
    ? layout.columns.length < MAX_COLUMNS
    : found.column.panes.length < MAX_ROWS;
}

export function insertPane(
  layout: SplitLayout,
  at: { readonly paneId: string; readonly side: DropSide },
  target: ThreadRouteTarget | null,
  newId: string,
): SplitLayout | null {
  if (!canInsert(layout, at.paneId, at.side)) return null;
  const columnIndex = layout.columns.findIndex((column) =>
    column.panes.some((pane) => pane.id === at.paneId),
  );
  const column = layout.columns[columnIndex]!;
  if (at.side === "left" || at.side === "right") {
    const added: SplitColumn = {
      id: `${newId}:column`,
      size: 1,
      panes: [{ id: newId, target, size: 1 }],
    };
    const replacement = at.side === "left" ? [added, column] : [column, added];
    return {
      columns: equalize([
        ...layout.columns.slice(0, columnIndex),
        ...replacement,
        ...layout.columns.slice(columnIndex + 1),
      ]),
      activePaneId: newId,
    };
  }
  const paneIndex = column.panes.findIndex((pane) => pane.id === at.paneId);
  const pane = column.panes[paneIndex]!;
  const added: SplitPane = { id: newId, target, size: 1 };
  const replacement = at.side === "top" ? [added, pane] : [pane, added];
  return replaceColumn(
    layout,
    columnIndex,
    {
      ...column,
      panes: equalize([
        ...column.panes.slice(0, paneIndex),
        ...replacement,
        ...column.panes.slice(paneIndex + 1),
      ]),
    },
    newId,
  );
}

export function splitSingle(
  current: ThreadRouteTarget,
  side: DropSide,
  target: ThreadRouteTarget | null,
  ids: { readonly current: string; readonly added: string; readonly columns: [string, string] },
): SplitLayout {
  const single: SplitLayout = {
    columns: [
      { id: ids.columns[0], size: 1, panes: [{ id: ids.current, target: current, size: 1 }] },
    ],
    activePaneId: ids.current,
  };
  const split = insertPane(single, { paneId: ids.current, side }, target, ids.added)!;
  return {
    ...split,
    columns: split.columns.map((column) =>
      column.id === `${ids.added}:column` ? { ...column, id: ids.columns[1] } : column,
    ),
  };
}

export function appendColumn(
  layout: SplitLayout,
  target: ThreadRouteTarget | null,
  newId: string,
): SplitLayout | null {
  const last = layout.columns.at(-1)?.panes.at(-1);
  return last ? insertPane(layout, { paneId: last.id, side: "right" }, target, newId) : null;
}

export function removePane(layout: SplitLayout, paneId: string): SplitLayout {
  const columnIndex = layout.columns.findIndex((column) =>
    column.panes.some((pane) => pane.id === paneId),
  );
  if (columnIndex < 0) return layout;
  const column = layout.columns[columnIndex]!;
  const paneIndex = column.panes.findIndex((pane) => pane.id === paneId);
  const panes = normalize(column.panes.filter((pane) => pane.id !== paneId));
  const columns = normalize(
    panes.length === 0
      ? layout.columns.filter((_, index) => index !== columnIndex)
      : layout.columns.map((candidate, index) =>
          index === columnIndex ? { ...candidate, panes } : candidate,
        ),
  );
  if (layout.activePaneId !== paneId) return { columns, activePaneId: layout.activePaneId };
  const neighbourColumn = columns[Math.min(columnIndex, columns.length - 1)];
  const activePaneId =
    panes.length > 0
      ? panes[Math.min(paneIndex, panes.length - 1)]!.id
      : (neighbourColumn?.panes[0]?.id ?? null);
  return { columns, activePaneId };
}

export function setPaneTarget(
  layout: SplitLayout,
  paneId: string,
  target: ThreadRouteTarget | null,
): SplitLayout {
  return {
    ...layout,
    columns: layout.columns.map((column) => ({
      ...column,
      panes: column.panes.map((pane) => (pane.id === paneId ? { ...pane, target } : pane)),
    })),
  };
}

/** The pane in the adjacent column, at the same row (clamped), or null at the edge. */
export function neighborPane(
  layout: SplitLayout,
  paneId: string,
  direction: "left" | "right",
): SplitPane | null {
  const columnIndex = layout.columns.findIndex((column) =>
    column.panes.some((pane) => pane.id === paneId),
  );
  const column = layout.columns[columnIndex];
  const next = layout.columns[columnIndex + (direction === "left" ? -1 : 1)];
  if (!column || !next) return null;
  const row = column.panes.findIndex((pane) => pane.id === paneId);
  return next.panes[Math.min(row, next.panes.length - 1)] ?? null;
}

/** Exchanges the active pane's target with the next pane's (wrapping); the active pane follows its thread. */
export function swapActivePane(layout: SplitLayout): SplitLayout {
  const panes = layout.columns.flatMap((column) => column.panes);
  const index = panes.findIndex((pane) => pane.id === layout.activePaneId);
  const active = panes[index];
  const other = panes[(index + 1) % panes.length];
  if (!active || !other || other.id === active.id) return layout;
  return {
    columns: layout.columns.map((column) => ({
      ...column,
      panes: column.panes.map((pane) =>
        pane.id === active.id
          ? { ...pane, target: other.target }
          : pane.id === other.id
            ? { ...pane, target: active.target }
            : pane,
      ),
    })),
    activePaneId: other.id,
  };
}

export function resizeColumns(
  layout: SplitLayout,
  leftIndex: number,
  delta: number,
  min: number,
): SplitLayout {
  const sizes = moveBetween(layout.columns, leftIndex, delta, min);
  return sizes === null
    ? layout
    : { ...layout, columns: layout.columns.map((column, i) => ({ ...column, size: sizes[i]! })) };
}

export function resizeRows(
  layout: SplitLayout,
  columnId: string,
  upperIndex: number,
  delta: number,
  min: number,
): SplitLayout {
  const columnIndex = layout.columns.findIndex((column) => column.id === columnId);
  const column = layout.columns[columnIndex];
  if (!column) return layout;
  const sizes = moveBetween(column.panes, upperIndex, delta, min);
  return sizes === null
    ? layout
    : replaceColumn(
        layout,
        columnIndex,
        { ...column, panes: column.panes.map((pane, i) => ({ ...pane, size: sizes[i]! })) },
        layout.activePaneId,
      );
}

function replaceColumn(
  layout: SplitLayout,
  columnIndex: number,
  column: SplitColumn,
  activePaneId: string | null,
): SplitLayout {
  return {
    columns: layout.columns.map((candidate, index) => (index === columnIndex ? column : candidate)),
    activePaneId,
  };
}

function moveBetween(
  items: readonly { readonly size: number }[],
  index: number,
  delta: number,
  min: number,
): number[] | null {
  const first = items[index];
  const second = items[index + 1];
  if (!first || !second) return null;
  const total = first.size + second.size;
  if (total < 2 * min) return null;
  const next = Math.min(Math.max(first.size + delta, min), total - min);
  return items.map((item, i) => (i === index ? next : i === index + 1 ? total - next : item.size));
}

function equalize<T extends { readonly size: number }>(items: readonly T[]): T[] {
  return items.map((item) => ({ ...item, size: 1 / items.length }));
}

function normalize<T extends { readonly size: number }>(items: readonly T[]): T[] {
  const total = items.reduce((sum, item) => sum + item.size, 0);
  return total <= 0 ? [...items] : items.map((item) => ({ ...item, size: item.size / total }));
}
