import type { ScopedThreadRef } from "@t3tools/contracts";
import { createContext } from "react";

export const SplitPaneContext = createContext<{
  paneId: string;
  active: boolean;
  onClose: () => void;
  threadRef: ScopedThreadRef | null;
  /** The pane sits under the desktop window's own min/max/close buttons. */
  reserveTitleBarControlInset?: boolean;
  /** False for a window's only pane, which has no close button. */
  closable?: boolean;
  /** Opens a new session as another pane, from a button beside the close button. */
  onAddPane?: () => void;
} | null>(null);

/** How many of the pane's corner buttons (`SplitPaneCloseButton`) show. */
export function paneCornerButtonCount(
  pane: { readonly closable?: boolean; readonly onAddPane?: () => void } | null,
): number {
  if (pane === null) return 0;
  return (pane.closable === false ? 0 : 1) + (pane.onAddPane ? 1 : 0);
}
