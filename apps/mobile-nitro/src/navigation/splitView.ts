import { createContext, useContext } from "react";
import { type SplitView, SplitViewContext } from "nitro-ui-navigation";

import type { SplitRole } from "./splitView.logic.ts";

export {
  clearTabSplitLayout,
  getTabSplitLayout,
  reportTabSplitLayout,
  selectSplitDetail,
  shouldHideComposeTabBar,
  subscribeTabSplitLayout,
  type SplitRole,
  type TabSplitLayoutState,
} from "./splitView.logic.ts";

export const SplitRoleContext = createContext<SplitRole | null>(null);

/** Reads the enclosing split navigator's layout without throwing outside a split navigator. */
export function useOptionalSplitView(): SplitView | null {
  return useContext(SplitViewContext) ?? null;
}

/** Reads whether this screen is rendered in the sidebar, detail column, or presented sheet. */
export function useSplitRole(): SplitRole | null {
  return useContext(SplitRoleContext);
}

/** Whether the enclosing split navigator currently shows sidebar and detail side by side. */
export function useIsSplitExpanded(): boolean {
  const split = useOptionalSplitView();
  return split !== null && !split.isCollapsed;
}
