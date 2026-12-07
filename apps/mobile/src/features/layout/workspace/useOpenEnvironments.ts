import { useNavigation } from "@react-navigation/native";
import { Platform } from "react-native";

import { openEnvironments } from "../../settings/settings-navigation";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { workspaceTabColumns } from "./workspace-tab-navigation";

/** Opens Environments from a workspace list's connection title. */
export function useOpenEnvironments() {
  const navigation = useNavigation();
  const { layout } = useAdaptiveWorkspaceLayout();
  return () =>
    openEnvironments(navigation, workspaceTabColumns(Platform.OS, "threads", layout.usesSplitView));
}
