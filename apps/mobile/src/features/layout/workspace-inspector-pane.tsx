import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
import { View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";

import type { WorkspacePaneLayout } from "../../lib/layout";
import { WORKSPACE_PANE_SPRING, WORKSPACE_PANE_TIMING } from "./workspace-pane-animation";
import { WorkspacePaneDivider } from "./workspace-pane-divider";
import { InspectorPanes } from "./inspector-host";
import type { InspectorContent } from "./inspector-panes";
import { WorkspaceSettledContentWidthContext } from "./workspace-content-width";

/** Pass layout props to avoid an import cycle with AdaptiveWorkspaceLayout. */
export function WorkspaceInspectorPane(props: {
  readonly renderedInspectorWidth: SharedValue<number>;
  readonly workspaceWidth: number;
  readonly active?: boolean;
  readonly onClose: () => void;
  readonly onClosed?: () => void;
  readonly panes: WorkspacePaneLayout;
  readonly content: InspectorContent | undefined;
  readonly onResizeEnd: (width: number) => void;
}) {
  const gt = useGT();
  const { panes, renderedInspectorWidth } = props;
  const inspectorDragWidth = useSharedValue<number | null>(null);
  const inspectorWidth = panes.auxiliaryPaneWidth;
  const inspectorSupported = props.content !== undefined && inspectorWidth !== null;
  const inspectorVisible =
    inspectorSupported && panes.auxiliaryPaneVisible && (props.active ?? true);
  // Tucked behind its peek edge, the pane stays mounted at full width so its draft and scroll
  // survive; only its leading edge shows.
  const interactive = inspectorVisible && panes.carousel !== "sidebar";
  const inspectorProgress = useSharedValue(inspectorVisible ? 1 : 0);
  const resize = panes.auxiliaryPaneResize;
  const { workspaceWidth } = props;
  const previousWorkspaceWidth = useRef(workspaceWidth);
  const targetWidth = inspectorVisible ? panes.auxiliaryPaneRevealedWidth : 0;

  const onClosed = useEffectEvent(() => props.onClosed?.());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animates the inspector's visibility independently from its width
  useEffect(() => {
    inspectorProgress.set(
      withTiming(inspectorVisible ? 1 : 0, WORKSPACE_PANE_TIMING, (finished) => {
        if (finished === true && !inspectorVisible) scheduleOnRN(onClosed);
      }),
    );
  }, [inspectorProgress, inspectorVisible]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the layout to the released width and clears the guide in one UI worklet
  useLayoutEffect(() => {
    const geometryChanged = previousWorkspaceWidth.current !== workspaceWidth;
    previousWorkspaceWidth.current = workspaceWidth;
    scheduleOnUI(() => {
      "worklet";
      renderedInspectorWidth.set(
        geometryChanged || inspectorDragWidth.get() === targetWidth
          ? targetWidth
          : withSpring(targetWidth, WORKSPACE_PANE_SPRING),
      );
      inspectorDragWidth.set(null);
    });
  }, [inspectorDragWidth, renderedInspectorWidth, targetWidth, workspaceWidth]);

  const inspectorStyle = useAnimatedStyle(() => ({
    opacity: inspectorProgress.get(),
    transform: [{ translateX: (1 - inspectorProgress.get()) * 24 }],
    width: renderedInspectorWidth.get(),
  }));

  return (
    <>
      {interactive && resize !== null ? (
        <WorkspacePaneDivider
          accessibilityLabel={gt("Resize detail pane")}
          currentWidth={inspectorWidth ?? 0}
          resizeDirection={-1}
          resize={resize}
          renderedWidth={renderedInspectorWidth}
          dragWidth={inspectorDragWidth}
          onResizeEnd={props.onResizeEnd}
        />
      ) : null}
      {inspectorSupported ? (
        <Animated.View
          className="shrink-0 overflow-hidden"
          accessibilityElementsHidden={!interactive}
          collapsable={false}
          importantForAccessibility={interactive ? "auto" : "no-hide-descendants"}
          pointerEvents={interactive ? "auto" : "none"}
          style={inspectorStyle}
        >
          <View className="flex-1" style={{ width: inspectorWidth }}>
            <WorkspaceSettledContentWidthContext value={inspectorWidth}>
              <InspectorPanes content={props.content} onClose={props.onClose} />
            </WorkspaceSettledContentWidthContext>
          </View>
        </Animated.View>
      ) : null}
    </>
  );
}
