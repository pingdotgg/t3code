import { createContext } from "react";

import type { PaneTarget } from "./paneTargets";

/**
 * True for a primary Code thread while split panes sit beside it. Its window-corner controls
 * then pin to its own column instead of the window, where they would cover the rightmost pane.
 */
export const SplitViewActiveContext = createContext(false);

export interface WorkspacePaneContextValue {
  readonly paneId: string;
  readonly isFocused: boolean;
  readonly isSplit: boolean;
  readonly isPrimaryPane: boolean;
  readonly onNavigateInPane: (target: PaneTarget) => void;
  readonly onClosePane: () => void;
  readonly onGoBackInPane: () => void;
  readonly canGoBackInPane: boolean;
}

export const WorkspacePaneContext = createContext<WorkspacePaneContextValue | null>(null);
