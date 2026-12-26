import type { ThreadHistoryMeta } from "../state/threads.ts";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";

import { type CanvasCopy, copyVisualId } from "@t3tools/client-runtime/preview/canvas-rows";

/** The chat's older turns to ask for next: the newest gap's, then the top's. */
export interface HistoryLoad {
  readonly cursor: string;
  readonly gapSeamItemId?: string;
}

/**
 * What the canvas loads next so it shows every visual in its thread, not only the recent turns
 * the chat loaded: nothing while a load runs or after one failed, or once the chat has it all.
 */
export function nextHistoryLoad(history: ThreadHistoryMeta): HistoryLoad | null {
  if (history.loading || history.error !== null) return null;
  const gap = history.gaps?.at(-1);
  if (gap !== undefined) return { cursor: gap.cursor, gapSeamItemId: gap.seamItemId };
  return history.hasMoreHistory && history.historyCursor !== null
    ? { cursor: history.historyCursor }
    : null;
}

/** Where a thread's visuals came from: the chat row of each, and the page each copy copies. */
export interface CanvasHistory {
  /** Each chat item's place in the thread. */
  readonly ordinals: ReadonlyMap<string, number>;
  /** Each copy's visual id, and the visual it copies. */
  readonly copies: ReadonlyMap<string, string>;
  /** The newest chat item loaded, or null when the chat has none yet. */
  readonly newest: number | null;
}

export function canvasHistory(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  copies: ReadonlyArray<CanvasCopy>,
): CanvasHistory {
  const ordinals = new Map<string, number>();
  let newest: number | null = null;
  for (const row of items) {
    ordinals.set(row.item.id, row.item.ordinal);
    if (newest === null || row.item.ordinal > newest) newest = row.item.ordinal;
  }
  return {
    ordinals,
    copies: new Map(copies.map((copy) => [copyVisualId(copy.path), copy.of])),
    newest,
  };
}

/** A visual as the canvas shows it, and the version it shows. */
export interface ShownVisual {
  readonly id: string;
  readonly version: string;
}

/** What a canvas had shown: each visual at its version, and the newest chat item then. */
export interface ShownBefore {
  /** Each visual's `shownKey`. */
  readonly keys: ReadonlySet<string>;
  readonly newest: number | null;
}

const VERSION_MARK = "\u0000";

/** A visual at its version, so a change the agent made reads as a different key. */
export function shownKey(visual: ShownVisual): string {
  return `${visual.id}${VERSION_MARK}${visual.version}`;
}

/** The chat item a visual came from: its id is the item's, with its place among the item's. */
function sourceItemId(visualId: string): string {
  const mark = visualId.lastIndexOf("#");
  return mark !== -1 && /^\d+$/.test(visualId.slice(mark + 1)) ? visualId.slice(0, mark) : visualId;
}

/**
 * The visuals to point out: each one the agent changed, each new one from a chat item newer than
 * what was loaded, and each new copy of a visual already shown. A visual from older turns
 * loading in is not new, only now in view.
 */
export function freshVisuals(
  before: ShownBefore,
  shown: ReadonlyArray<ShownVisual>,
  history: CanvasHistory,
): ReadonlySet<string> {
  const knownIds = new Set([...before.keys].map((key) => key.split(VERSION_MARK, 1)[0]!));
  const fresh = new Set<string>();
  for (const visual of shown) {
    if (before.keys.has(shownKey(visual))) continue;
    if (knownIds.has(visual.id)) {
      fresh.add(visual.id);
      continue;
    }
    const copied = history.copies.get(visual.id);
    if (copied !== undefined) {
      if (knownIds.has(copied)) fresh.add(visual.id);
      continue;
    }
    const ordinal = history.ordinals.get(sourceItemId(visual.id));
    if (ordinal === undefined || (before.newest !== null && ordinal > before.newest)) {
      fresh.add(visual.id);
    }
  }
  return fresh;
}
