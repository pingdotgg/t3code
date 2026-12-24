import { useMessages } from "gt-react-native";
import { use, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useDeviceType } from "../../../native/native-layout-metrics";
import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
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
  const deviceType = useDeviceType();
  const workspace = useWorkspaceTabControls();
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  const m = useMessages();
  const options = {
    ...pageRoute(),
    ...getCompactBrandHeaderOptions({ fontSize: 18, fontWeight: "800" }, m),
  };
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const showDock = deviceType === "pad" && workspace !== null;
  const stack = (
    <StandaloneStack surface="sidebar" options={options}>
      {props.children}
    </StandaloneStack>
  );
  return (
    <View
      testID="thread-navigation-sidebar"
      className="flex-1 border-border bg-drawer"
      style={{ borderRightWidth: StyleSheet.hairlineWidth, width: props.width }}
    >
      {showDock ? (
        <WorkspaceTabsContext
          value={{
            ...workspace,
            bottomClearance: workspaceDockBottomClearance({
              bottomInset: insets.bottom,
              keyboardHeight,
            }),
          }}
        >
          {stack}
          {tabActive ? <WorkspaceTabDock placement="column" /> : null}
        </WorkspaceTabsContext>
      ) : (
        stack
      )}
    </View>
  );
}
