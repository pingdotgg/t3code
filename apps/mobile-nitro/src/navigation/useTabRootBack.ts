import { useMemo } from "react";
import { type TabNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";

import type { TabRoutes } from "../routes.ts";

/**
 * Options for a tab's first page. Android Back there shows the tab the app opens on, as apps/mobile
 * does, and leaves the app only from that tab.
 */
export function useTabRootBack(): { readonly onAndroidBackPress?: () => void } {
  const navigation = useNavigation<TabNavigationProp<TabRoutes>>();
  const tab = useRoute().name;
  const tabs = navigation.getState().routeNames;
  const home = tabs.includes("Chats") ? "Chats" : tabs[0];
  return useMemo(
    () =>
      home === undefined || home === tab
        ? {}
        : { onAndroidBackPress: () => navigation.navigate(home) },
    [home, navigation, tab],
  );
}
