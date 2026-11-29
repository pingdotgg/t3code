import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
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

/** Pass layout props to avoid an import cycle with AdaptiveWorkspaceLayout. */
export function WorkspaceInspectorPane(props: {
  readonly renderedInspectorWidth: SharedValue<number>;
  readonly settledInspectorWidth: SharedValue<number>;
  readonly workspaceWidth: number;
  readonly inspectorDragWidth: SharedValue<number | null>;
  readonly active?: boolean;
  readonly onClose: () => void;
  readonly onClosed?: () => void;
  readonly panes: WorkspacePaneLayout;
  readonly content: InspectorContent | undefined;
  readonly onResizeEnd: (width: number) => void;
}) {
  const gt = useGT();
  const { panes, renderedInspectorWidth, settledInspectorWidth, inspectorDragWidth } = props;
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the live width back to the committed layout in one UI worklet
  useLayoutEffect(() => {
    const geometryChanged = previousWorkspaceWidth.current !== workspaceWidth;
    previousWorkspaceWidth.current = workspaceWidth;
    scheduleOnUI(() => {
      "worklet";
      settledInspectorWidth.set(
        geometryChanged || inspectorDragWidth.get() === targetWidth
          ? targetWidth
          : withSpring(targetWidth, WORKSPACE_PANE_SPRING),
      );
      inspectorDragWidth.set(null);
    });
  }, [inspectorDragWidth, settledInspectorWidth, targetWidth, workspaceWidth]);

  const inspectorStyle = useAnimatedStyle(() => ({
    opacity: inspectorProgress.get(),
    transform: [{ translateX: (1 - inspectorProgress.get()) * 24 }],
    width: renderedInspectorWidth.get(),
  }));
  const inspectorContentStyle = useAnimatedStyle(() => ({
    width: inspectorDragWidth.get() ?? inspectorWidth ?? 0,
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
          <Animated.View className="flex-1" style={inspectorContentStyle}>
            <InspectorPanes content={props.content} onClose={props.onClose} />
          </Animated.View>
        </Animated.View>
      ) : null}
    </>
  );
}
