import { useNavigation } from "@react-navigation/native";
import { Platform } from "react-native";

import { openSettings } from "../../settings/settings-navigation";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { workspaceTabColumns } from "./workspace-tab-navigation";

/**
 * Opens Environments from a list's connection status, over that list so Back returns to it.
 * The first page in an iOS detail column has no Back, so there it opens in the Settings tab.
 */
export function useOpenEnvironments() {
  const navigation = useNavigation();
  const { layout } = useAdaptiveWorkspaceLayout();
  return () => {
    if (workspaceTabColumns(Platform.OS, "threads", layout.usesSplitView)) {
      openSettings(navigation, "SettingsEnvironments");
    } else {
      navigation.navigate("SettingsEnvironments", undefined, { pop: true });
    }
  };
}
