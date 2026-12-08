import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { cn } from "../../../lib/cn";
import {
  HALO_PHONE_DOCK_TABS,
  HALO_TAB_ROW_HEIGHT,
  haloDockSelection,
  haloTabBarHeight,
} from "./halo-phone-tabs";
import { NAVIGATION_TAB_ICONS, WORKSPACE_TAB_LABELS } from "./navigation-tabs";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useWorkspaceTabControls, useWorkspaceTabsSelector } from "./WorkspaceTabsContext";

// The bar only draws on iPhone; the Android names just satisfy the shared symbol type.
const SELECTED_ICONS: Partial<Record<string, AppSymbolName>> = {
  threads: { ios: "text.bubble.fill", android: "chat" },
  workspace: { ios: "square.grid.2x2.fill", android: "folder" },
};

/** Halo's iPhone tab bar: a solid row along the bottom edge, with a pill behind the open tab. */
export function HaloPhoneTabBar() {
  const gt = useGT();
  const m = useMessages();
  const selectedTab = useWorkspaceTabsSelector((state) => state.selectedTab) ?? "threads";
  const settingsOpen = useWorkspaceTabControls()?.settingsOpen ?? false;
  const selectTab = useSelectWorkspaceTab();
  const insets = useSafeAreaInsets();
  const selected = haloDockSelection(selectedTab, settingsOpen);
  const height = haloTabBarHeight(insets.bottom);
  return (
    <View
      accessibilityRole="tabbar"
      // The Chat list sits on the drawer surface; the other tabs on the screen surface.
      className={cn(
        "absolute inset-x-0 bottom-0 flex-row px-6",
        selected === "threads" ? "bg-drawer" : "bg-screen",
      )}
      style={{ height, paddingBottom: height - HALO_TAB_ROW_HEIGHT }}
    >
      {HALO_PHONE_DOCK_TABS.map((tab) => {
        const active = tab === selected;
        const icon =
          tab === "settings"
            ? "gearshape"
            : active
              ? (SELECTED_ICONS[tab] ?? NAVIGATION_TAB_ICONS[tab])
              : NAVIGATION_TAB_ICONS[tab];
        return (
          <Pressable
            key={tab}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={tab === "settings" ? gt`Settings` : m(WORKSPACE_TAB_LABELS[tab])}
            onPress={() => selectTab(tab)}
            className="flex-1 items-center justify-center"
          >
            <View
              className={cn(
                "h-10 w-16 items-center justify-center rounded-full",
                active && "bg-foreground/10",
              )}
            >
              <SymbolView
                name={icon}
                size={21}
                tintColorClassName={active ? "accent-foreground" : "accent-foreground-muted"}
              />
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}
