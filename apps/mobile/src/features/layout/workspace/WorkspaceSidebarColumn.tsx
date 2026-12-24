import { useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useDeviceType } from "../../../native/native-layout-metrics";
import { StandaloneStack } from "../nested-stacks";
import { pageRoute } from "../route-options";
import { getCompactBrandHeaderOptions } from "./brand-header-options";
import { WorkspaceTabDock } from "./WorkspaceTabDock";
import { WorkspaceTabsContext, useWorkspaceTabControls } from "./WorkspaceTabsContext";
import { workspaceDockBottomClearance } from "./workspace-tabs-state";

/** The iOS sidebar column hosts its own stack so it gets a native bar with the brand title. */
export function WorkspaceSidebarColumn(props: {
  readonly width: number;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const workspace = useWorkspaceTabControls()!;
  const { bottom } = useSafeAreaInsets();
  const showsDock = useDeviceType() === "pad";
  const bottomClearance = showsDock
    ? workspaceDockBottomClearance({ bottomInset: bottom, keyboardHeight: 0 })
    : workspace.bottomClearance;
  const options = {
    ...pageRoute(),
    ...getCompactBrandHeaderOptions({ fontSize: 18, fontWeight: "800" }, m),
  };
  return (
    <View
      testID="thread-navigation-sidebar"
      className="flex-1 border-border bg-drawer"
      style={{ borderRightWidth: StyleSheet.hairlineWidth, width: props.width }}
    >
      <WorkspaceTabsContext value={{ ...workspace, bottomClearance }}>
        <StandaloneStack surface="sidebar" options={options}>
          {props.children}
        </StandaloneStack>
        {showsDock ? <WorkspaceTabDock placement="column" /> : null}
      </WorkspaceTabsContext>
    </View>
  );
}
