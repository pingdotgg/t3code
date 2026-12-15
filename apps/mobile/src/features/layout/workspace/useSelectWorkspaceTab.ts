import { Keyboard } from "react-native";

import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useWorkspaceTabControls } from "./WorkspaceTabsContext";
import type { WorkspaceTab } from "./workspace-tabs-state";

/** Opens a workspace tab, Settings included, from a tab bar, rail, toolbar or command. */
export function useSelectWorkspaceTab() {
  const controls = useWorkspaceTabControls();
  const { openWorkspaceTab } = useAdaptiveWorkspaceLayout();
  return (tab: WorkspaceTab | "settings") => {
    Keyboard.dismiss();
    const reselected = tab !== "settings" && controls?.isTabActive(tab) === true;
    openWorkspaceTab(tab, { reselected });
    if (tab !== "settings") controls?.dispatch({ type: "select", tab });
  };
}
