import type { ScopedThreadRef } from "@t3tools/contracts";
import { createContext } from "react";

export const SplitPaneContext = createContext<{
  paneId: string;
  active: boolean;
  onClose: () => void;
  threadRef: ScopedThreadRef | null;
  /** The pane sits under the desktop window's own min/max/close buttons. */
  reserveTitleBarControlInset?: boolean;
} | null>(null);
