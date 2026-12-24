import { use, useEffect, useEffectEvent } from "react";
import {
  NavigationContainerRefContext,
  NavigationContext,
  NavigationRouteContext,
  useNavigationState,
} from "@react-navigation/native";
import { StyleSheet, View } from "react-native";

import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { WorkspaceSidebarColumn } from "../layout/workspace/WorkspaceSidebarColumn";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import { WorkspaceThreadSidebar } from "../layout/workspace/WorkspaceThreadSidebar";
import { SettingsListContent, SettingsListScreen } from "./SettingsRouteScreen";
import { isSettingsRoute } from "./settings-navigation";

const HIDDEN_TAB = { active: false, isActive: () => false };

/**
 * The sidebar column before iPadOS 26, which has no sidebar route: the thread list, under the
 * Settings list while a Settings page is open beside it. The thread list stays mounted there,
 * so its search text and scroll position are still in place afterwards.
 */
export function WorkspaceSidebarBeforeIOS26(props: { readonly width: number }) {
  const settingsOpen = useWorkspaceTabControls()?.settingsOpen ?? false;
  const settingsPage = useNavigationState((state) => {
    const page = state.routes[state.routes.findIndex((route) => route.name === "Settings") + 1];
    return page && isSettingsRoute(page.name) ? page.name : null;
  });
  // Without a page, as after widening a compact window, the content column shows the list itself.
  const showsSettings = settingsOpen && settingsPage !== null && settingsPage !== "Settings";
  return (
    <>
      <View
        className="flex-1"
        accessibilityElementsHidden={showsSettings}
        pointerEvents={showsSettings ? "none" : "auto"}
        style={{ opacity: showsSettings ? 0 : 1 }}
      >
        <NativeWorkspaceTabActivityContext value={showsSettings ? HIDDEN_TAB : null}>
          <WorkspaceThreadSidebar />
        </NativeWorkspaceTabActivityContext>
      </View>
      {showsSettings ? (
        <View style={StyleSheet.absoluteFill}>
          <SettingsSidebar width={props.width} selected={settingsPage} />
        </View>
      ) : null}
    </>
  );
}

function SettingsSidebar(props: { readonly width: number; readonly selected: string }) {
  const navigation = use(NavigationContext);
  const container = use(NavigationContainerRefContext);
  const route = useNavigationState((state) =>
    state.routes.find((candidate) => candidate.name === "Settings"),
  );
  const workspace = useWorkspaceTabControls();
  const clearSearch = useEffectEvent(() =>
    workspace?.dispatch({ type: "query", tab: "settings", query: "" }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native search field goes with this column, so the query it showed must not filter the next one
  useEffect(() => () => clearSearch(), []);
  if (!route) return null;
  return (
    <WorkspaceSidebarColumn width={props.width}>
      <SettingsListScreen sidebar selected={props.selected}>
        {/* The sidebar column is a separate navigator; rows must act on the workspace's. */}
        <NavigationContainerRefContext value={container}>
          <NavigationContext value={navigation}>
            <NavigationRouteContext value={route}>
              <SettingsListContent />
            </NavigationRouteContext>
          </NavigationContext>
        </NavigationContainerRefContext>
      </SettingsListScreen>
    </WorkspaceSidebarColumn>
  );
}
