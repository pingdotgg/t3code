import { useGT } from "gt-react-native";

import { withNativeGlassHeaderItem } from "../native-glass-header-items";
import { haloOpenedFromWorkspace } from "./halo-phone-tabs";
import { HALO_PHONE_TABS } from "./halo-phone-tabs-platform";
import type { NavigationTab } from "./navigation-tab-order";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";

/** On iPhone, pull requests and issues open from the Workspace page and lead back to it. */
export function useHaloWorkspaceBackHeaderItems(selected: NavigationTab, settingsOpen: boolean) {
  const gt = useGT();
  const selectTab = useSelectWorkspaceTab();
  if (!HALO_PHONE_TABS || settingsOpen || !haloOpenedFromWorkspace(selected)) return [];
  return [
    withNativeGlassHeaderItem({
      type: "button" as const,
      identifier: "halo-workspace-back",
      accessibilityLabel: gt`Back to Workspace`,
      label: gt`Back to Workspace`,
      icon: { type: "sfSymbol" as const, name: "chevron.left" },
      onPress: () => selectTab("workspace"),
    }),
  ];
}
