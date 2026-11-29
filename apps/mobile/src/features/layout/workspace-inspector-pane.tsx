import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import Animated, {
  cubicBezier,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

import type { WorkspacePaneLayout } from "../../lib/layout";
import { WORKSPACE_PANE_SPRING, WORKSPACE_PANE_TIMING } from "./workspace-pane-animation";
import { WorkspacePaneDivider } from "./workspace-pane-divider";
import { InspectorPanes } from "./inspector-host";
import type { InspectorContent } from "./inspector-panes";

// CSS form of WORKSPACE_PANE_TIMING's Easing.bezier(0.22, 1, 0.36, 1).
const PANE_EASING = cubicBezier(0.22, 1, 0.36, 1);

/** Pass layout props to avoid an import cycle with AdaptiveWorkspaceLayout. */
export function WorkspaceInspectorPane(props: {
  readonly renderedInspectorWidth: SharedValue<number>;
  readonly active?: boolean;
  readonly onClose: () => void;
  readonly onClosed?: () => void;
  readonly panes: WorkspacePaneLayout;
  readonly content: InspectorContent | undefined;
  readonly setAuxiliaryPaneWidth: (width: number) => void;
}) {
  const gt = useGT();
  const { panes, setAuxiliaryPaneWidth } = props;
  const inspectorWidth = panes.auxiliaryPaneWidth;
  const inspectorSupported = props.content !== undefined && inspectorWidth !== null;
  const inspectorVisible =
    inspectorSupported && panes.auxiliaryPaneVisible && (props.active ?? true);
  // Tucked behind its peek edge, the pane stays mounted at full width so its draft and scroll
  // survive; only its leading edge shows.
  const interactive = inspectorVisible && panes.carousel !== "sidebar";
  const resizeStartWidth = useRef(0);
  const [resizing, setResizing] = useState(false);

  const inspectorProgress = useSharedValue(inspectorVisible ? 1 : 0);
  const { renderedInspectorWidth } = props;
  const reduceMotion = useReducedMotion();

  const onClosed = props.onClosed;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animates the Reanimated inspector progress and width shared values when visibility or width changes
  useEffect(() => {
    inspectorProgress.set(
      withTiming(inspectorVisible ? 1 : 0, WORKSPACE_PANE_TIMING, (finished) => {
        if (finished === true && !inspectorVisible && onClosed !== undefined) {
          runOnJS(onClosed)();
        }
      }),
    );
    const targetWidth = inspectorVisible ? panes.auxiliaryPaneRevealedWidth : 0;
    renderedInspectorWidth.set(
      resizing ? targetWidth : withSpring(targetWidth, WORKSPACE_PANE_SPRING),
    );
  }, [
    inspectorProgress,
    inspectorVisible,
    onClosed,
    panes.auxiliaryPaneRevealedWidth,
    renderedInspectorWidth,
    resizing,
  ]);

  const inspectorStyle = useAnimatedStyle(
    () => ({
      opacity: inspectorProgress.value,
      transform: [{ translateX: (1 - inspectorProgress.value) * 24 }],
      width: renderedInspectorWidth.value,
    }),
    [],
  );
  // A hidden or resizing pane takes its width at once; a visible one eases with the column.
  const inspectorContentStyle = {
    width: inspectorWidth ?? 0,
    transitionProperty: "width",
    transitionDuration:
      !inspectorVisible || resizing || reduceMotion ? 0 : WORKSPACE_PANE_TIMING.duration,
    transitionTimingFunction: PANE_EASING,
  } as const;
  const beginResize = () => {
    resizeStartWidth.current = inspectorWidth ?? 0;
    setResizing(true);
  };
  const resizeBy = (delta: number) => {
    setAuxiliaryPaneWidth(resizeStartWidth.current + delta);
  };
  const endResize = () => {
    setResizing(false);
  };

  return (
    <>
      {/* A hinge gap can't be dragged across, so a hinge-aligned inspector keeps its width. */}
      {interactive && panes.auxiliaryPaneGap === 0 ? (
        <WorkspacePaneDivider
          accessibilityLabel={gt("Resize detail pane")}
          currentWidth={inspectorWidth ?? 0}
          resizeDirection={-1}
          onResizeStart={beginResize}
          onResizeBy={resizeBy}
          onResizeEnd={endResize}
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
