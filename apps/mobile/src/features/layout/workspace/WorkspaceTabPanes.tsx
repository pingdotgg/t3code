import { RegistryContext } from "@effect/atom-react";
import { Activity, use, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";

import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import { makeHoldingRegistry } from "../../../state/holding-registry";

/** How long a hidden tab other than home stays live before it gives up its native views. */
export const HIDDEN_TAB_LIVE_MS = 60_000;

/**
 * A tab mounts on first visit, then stays live under the shown one: `<Activity>`'s `display:none`
 * makes Fabric rebuild a pane's views. Shown-tab-only code reads the tab activity context, and a
 * hidden pane hears of atom changes only once shown. Live views cost memory, so a tab other than
 * `home` hidden for a while goes under `<Activity>`, keeping its React state but not its views.
 */
export function WorkspaceTabPanes<Tab extends string>(props: {
  readonly tabs: readonly Tab[];
  /** Null while a pane outside these tabs is shown over them. */
  readonly selected: Tab | null;
  readonly home: Tab;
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
            staysLive={tab === props.home}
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
  readonly staysLive: boolean;
  readonly renderTab: (tab: Tab) => ReactNode;
}) {
  // Whether this pane is the shown one, read by cleanups after the switch has committed.
  const activeRef = useRef(props.active);
  const parentRegistry = use(RegistryContext);
  const [holdingRegistry] = useState(() => makeHoldingRegistry(parentRegistry));
  const [frozen, setFrozen] = useState(false);
  if (frozen && props.active) setFrozen(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed active flag to a ref that cleanups read, and releases held atom notices before the shown pane paints
  useLayoutEffect(() => {
    activeRef.current = props.active;
    holdingRegistry.setHolding(!props.active);
  }, [props.active, holdingRegistry]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer: the hidden pane freezes once it has stayed hidden long enough
  useEffect(() => {
    if (props.active || props.staysLive) return;
    const timer = setTimeout(() => setFrozen(true), HIDDEN_TAB_LIVE_MS);
    return () => clearTimeout(timer);
  }, [props.active, props.staysLive]);
  const activity = { active: props.active, isActive: () => activeRef.current };
  return (
    <RegistryContext value={holdingRegistry.registry}>
      <NativeWorkspaceTabActivityContext value={activity}>
        <Activity mode={frozen ? "hidden" : "visible"}>
          <View
            style={[StyleSheet.absoluteFill, !props.active && styles.hidden]}
            pointerEvents={props.active ? "auto" : "none"}
            importantForAccessibility={props.active ? "auto" : "no-hide-descendants"}
            accessibilityElementsHidden={!props.active}
          >
            {props.renderTab(props.tab)}
          </View>
        </Activity>
      </NativeWorkspaceTabActivityContext>
    </RegistryContext>
  );
}

const styles = StyleSheet.create({ hidden: { opacity: 0 } });
