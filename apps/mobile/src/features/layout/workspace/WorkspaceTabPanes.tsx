import { RegistryContext } from "@effect/atom-react";
import { use, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";

import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import { makeHoldingRegistry } from "../../../state/holding-registry";

/**
 * A tab mounts on first visit, then stays a live native view under the shown one, like iOS's
 * retained tabs. `display: none` (what `<Activity>` does) makes Fabric rebuild a pane's views on
 * every switch. Shown-tab-only code reads the tab activity context, and a hidden pane hears of atom
 * changes only once shown.
 */
export function WorkspaceTabPanes<Tab extends string>(props: {
  readonly tabs: readonly Tab[];
  /** Null while a pane outside these tabs is shown over them. */
  readonly selected: Tab | null;
  readonly renderTab: (tab: Tab) => ReactNode;
}) {
  const [visited, setVisited] = useState<readonly Tab[]>(() =>
    props.selected === null ? [] : [props.selected],
  );
  if (props.selected !== null && !visited.includes(props.selected)) {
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
export function WorkspaceTabPane<Tab extends string>(props: {
  readonly tab: Tab;
  readonly active: boolean;
  readonly renderTab: (tab: Tab) => ReactNode;
}) {
  // Whether this pane is the shown one, read by cleanups after the switch has committed.
  const activeRef = useRef(props.active);
  const parentRegistry = use(RegistryContext);
  const [holdingRegistry] = useState(() => makeHoldingRegistry(parentRegistry));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed active flag to a ref that cleanups read, and releases held atom notices before the shown pane paints
  useLayoutEffect(() => {
    activeRef.current = props.active;
    holdingRegistry.setHolding(!props.active);
  }, [props.active, holdingRegistry]);
  const activity = { active: props.active, isActive: () => activeRef.current };
  return (
    <RegistryContext value={holdingRegistry.registry}>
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
    </RegistryContext>
  );
}

const styles = StyleSheet.create({ hidden: { opacity: 0 } });
