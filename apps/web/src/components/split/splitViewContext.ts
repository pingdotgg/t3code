import { createContext, use } from "react";

import { type SplitViewStore, useSplitViewStore } from "../../splitViewStore";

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

/**
 * The split layout this part of the app shows: the main window's, or a thread pop-out's own.
 * Only the main window's layout follows the URL.
 */
export const SplitViewStoreContext = createContext<SplitViewStore>(useSplitViewStore);

export const useSplitViewStoreApi = (): SplitViewStore => use(SplitViewStoreContext);
