import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";

import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";

/**
 * A tab mounts on first visit, then stays a live native view under the shown one, like iOS's
 * retained tabs. `display: none` (what `<Activity>` does) makes Fabric rebuild a pane's views on
 * every switch. Code that must act for the shown tab only reads `NativeWorkspaceTabActivityContext`.
 */
export function WorkspaceTabPanes<Tab extends string>(props: {
  readonly tabs: readonly Tab[];
  readonly selected: Tab;
  readonly renderTab: (tab: Tab) => ReactNode;
}) {
  const [visited, setVisited] = useState<readonly Tab[]>(() => [props.selected]);
  if (!visited.includes(props.selected)) {
    setVisited([...visited, props.selected]);
  }
  return (
    <View className="flex-1">
      {props.tabs.map((tab) =>
        visited.includes(tab) ? (
          <WorkspaceTabPane
            key={tab}
            tab={tab}
            active={tab === props.selected}
            renderTab={props.renderTab}
          />
        ) : null,
      )}
    </View>
  );
}

// A component of its own so the compiler keeps each pane's element while its inputs hold: a
// selection change then re-renders only what reads the selection, not every mounted tab.
function WorkspaceTabPane<Tab extends string>(props: {
  readonly tab: Tab;
  readonly active: boolean;
  readonly renderTab: (tab: Tab) => ReactNode;
}) {
  // Whether this pane is the shown one, read by cleanups after the switch has committed.
  const activeRef = useRef(props.active);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed active flag to a ref that cleanups read after the tab switch commits
  useLayoutEffect(() => {
    activeRef.current = props.active;
  }, [props.active]);
  const activity = { active: props.active, isActive: () => activeRef.current };
  return (
    <NativeWorkspaceTabActivityContext value={activity}>
      <View
        style={[StyleSheet.absoluteFill, !props.active && styles.hidden]}
        pointerEvents={props.active ? "auto" : "none"}
        importantForAccessibility={props.active ? "auto" : "no-hide-descendants"}
        accessibilityElementsHidden={!props.active}
      >
        {props.renderTab(props.tab)}
      </View>
    </NativeWorkspaceTabActivityContext>
  );
}

const styles = StyleSheet.create({ hidden: { opacity: 0 } });
