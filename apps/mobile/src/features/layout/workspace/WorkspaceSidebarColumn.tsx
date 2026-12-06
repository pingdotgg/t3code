import { useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";

import { StandaloneStack } from "../nested-stacks";
import { pageRoute } from "../route-options";
import { getCompactBrandHeaderOptions } from "./brand-header-options";

/** The iOS sidebar column hosts its own stack so it gets a native bar with the brand title. */
export function WorkspaceSidebarColumn(props: {
  readonly width: number;
  readonly compact?: boolean;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const content = props.compact ? (
    props.children
  ) : (
    <StandaloneStack
      surface="sidebar"
      options={{
        ...pageRoute(),
        ...getCompactBrandHeaderOptions({ fontSize: 18, fontWeight: "800" }, m),
      }}
    >
      {props.children}
    </StandaloneStack>
  );
  return (
    <View
      testID="thread-navigation-sidebar"
      className="flex-1 border-border bg-drawer"
      style={{ borderRightWidth: StyleSheet.hairlineWidth, width: props.width }}
    >
      {content}
    </View>
  );
}
