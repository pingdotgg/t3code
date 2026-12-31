import type { LegendListRef } from "@legendapp/list/react-native";

export interface ThreadEndScroll {
  readonly request: (list: LegendListRef | null) => void;
  /** Call when the list starts its own scroll to the end, and the result once that settles. */
  readonly trackListScroll: () => (list: LegendListRef | null) => void;
  readonly onContentSizeChange: (list: LegendListRef | null) => void;
  readonly onScroll: (list: LegendListRef | null, y: number) => void;
  readonly cancel: () => void;
}

/** Only Android needs to correct the list's scrolls to the end; see threadEndScroll.android.ts. */
export function createThreadEndScroll(): ThreadEndScroll | null {
  return null;
}
