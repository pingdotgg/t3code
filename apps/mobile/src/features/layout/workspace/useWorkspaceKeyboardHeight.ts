import { useKeyboardState } from "react-native-keyboard-controller";

import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useWorkspaceTabControls, useWorkspaceTabsSelector } from "./WorkspaceTabsContext";

/**
 * The keyboard height an iOS workspace list must clear. On its own, a list only shares the screen
 * with its search keyboard; any other belongs to something over it, such as the rename alert.
 * Beside a detail column, the composer's keyboard covers the list too.
 */
export function useWorkspaceKeyboardHeight(): number {
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  const { layout } = useAdaptiveWorkspaceLayout();
  const settingsOpen = useWorkspaceTabControls()?.settingsOpen ?? false;
  const searchMode = useWorkspaceTabsSelector(
    (state) => state.tabs[settingsOpen ? "settings" : state.selectedTab].searchMode,
  );
  return layout.usesSplitView || searchMode === "active" ? keyboardHeight : 0;
}
