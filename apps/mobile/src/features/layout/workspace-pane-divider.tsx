import { useGT } from "gt-react-native";
import { useEffectEvent } from "react";
import { Platform, StyleSheet, View, type AccessibilityActionEvent } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { cn } from "../../lib/cn";
import {
  ANDROID_WORKSPACE_CONTENT_END_GAP,
  constrainAuxiliaryPaneWidth,
  type AuxiliaryPaneResize,
} from "../../lib/layout";

const ACCESSIBILITY_RESIZE_STEP = 24;
const HAIRLINE_WIDTH = StyleSheet.hairlineWidth;

type WorkspacePaneDividerProps = {
  readonly accessibilityLabel: string;
  readonly currentWidth: number;
  readonly resizeDirection: 1 | -1;
} & (
  | {
      readonly resize?: undefined;
      readonly onResizeStart?: () => void;
      readonly onResizeBy: (delta: number) => void;
    }
  | {
      readonly resize: AuxiliaryPaneResize;
      readonly renderedWidth: SharedValue<number>;
      readonly dragWidth: SharedValue<number | null>;
      readonly onResizeEnd: (width: number) => void;
    }
);

export function WorkspacePaneDivider(props: WorkspacePaneDividerProps) {
  const gt = useGT();
  const android = Platform.OS === "android";
  const { resize, resizeDirection, currentWidth } = props;
  const dragWidth = resize === undefined ? undefined : props.dragWidth;
  const renderedWidth = resize === undefined ? undefined : props.renderedWidth;
  const dragging = useSharedValue(false);
  const origin = useSharedValue({ x: 0, width: 0 });
  const startNativeResize = useEffectEvent(() => {
    if (props.resize === undefined) props.onResizeStart?.();
  });
  const resizeNative = useEffectEvent((delta: number) => {
    if (props.resize === undefined) props.onResizeBy(delta);
  });
  const endResize = useEffectEvent((width: number) => {
    if (props.resize !== undefined) props.onResizeEnd(width);
  });

  const resizeGesture = usePanGesture({
    activeOffsetX: [-4, 4],
    failOffsetY: [-24, 24],
    onActivate: (event) => {
      "worklet";
      if (dragWidth?.get() != null) return;
      dragging.set(true);
      if (dragWidth === undefined || renderedWidth === undefined) {
        scheduleOnRN(startNativeResize);
        return;
      }
      const width = renderedWidth.get();
      origin.set({ x: event.absoluteX, width });
      dragWidth.set(width);
    },
    onUpdate: (event) => {
      "worklet";
      if (!dragging.get()) return;
      if (dragWidth === undefined || resize === undefined) {
        scheduleOnRN(resizeNative, event.translationX * resizeDirection);
      } else if (dragWidth.get() !== null) {
        // The handle moves with the row, so measure the touch in window coordinates.
        const start = origin.get();
        const delta = (event.absoluteX - start.x) * resizeDirection;
        dragWidth.set(constrainAuxiliaryPaneWidth(start.width + delta, resize));
      }
    },
    onDeactivate: (event) => {
      "worklet";
      if (!dragging.get()) return;
      dragging.set(false);
      if (dragWidth === undefined) return;
      const width = dragWidth.get();
      if (!event.canceled && width !== null && width !== currentWidth) {
        scheduleOnRN(endResize, width);
      } else {
        dragWidth.set(null);
      }
    },
  });

  const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
    const action = event.nativeEvent.actionName;
    if (action !== "increment" && action !== "decrement") return;
    const delta = action === "increment" ? ACCESSIBILITY_RESIZE_STEP : -ACCESSIBILITY_RESIZE_STEP;
    if (props.resize === undefined) {
      props.onResizeStart?.();
      props.onResizeBy(delta);
    } else {
      props.onResizeEnd(constrainAuxiliaryPaneWidth(currentWidth + delta, props.resize));
    }
  };

  const pillStyle = useAnimatedStyle(() => ({
    width: android ? 3 : dragging.get() ? 2 : HAIRLINE_WIDTH,
  }));
  const activeStyle = useAnimatedStyle(() => ({
    opacity: (dragWidth === undefined ? dragging.get() : dragWidth.get() !== null) ? 1 : 0,
  }));
  const translationStyle = useAnimatedStyle(() => {
    const preview = dragWidth?.get() ?? null;
    const offset = android ? -ANDROID_WORKSPACE_CONTENT_END_GAP / 2 : 0;
    return {
      transform: [
        {
          translateX:
            offset +
            (preview === null || renderedWidth === undefined
              ? 0
              : (preview - renderedWidth.get()) * resizeDirection),
        },
      ],
    };
  });

  return (
    <Animated.View
      pointerEvents="box-none"
      className={cn(
        "relative z-[100] items-center justify-center self-stretch",
        android ? "-mx-[24px] w-[48px]" : "-mx-[22px] w-[44px]",
      )}
      style={translationStyle}
    >
      {resize !== undefined ? (
        <Animated.View
          pointerEvents="none"
          className="absolute inset-y-0 bg-primary"
          style={[styles.guide, activeStyle]}
        />
      ) : null}
      <GestureDetector gesture={resizeGesture}>
        <View
          accessible
          collapsable={false}
          className={cn("w-full items-center justify-center", android ? "h-[56px]" : "h-full")}
          accessibilityActions={[
            { name: "increment", label: gt("Make pane wider") },
            { name: "decrement", label: gt("Make pane narrower") },
          ]}
          accessibilityLabel={props.accessibilityLabel}
          accessibilityRole="adjustable"
          accessibilityValue={{
            now: Math.round(currentWidth),
            text: gt("{width} points wide", { width: Math.round(currentWidth) }),
          }}
          onAccessibilityAction={handleAccessibilityAction}
        >
          <Animated.View
            pointerEvents="none"
            className={cn("overflow-hidden", android ? "h-9 rounded-full" : "h-full")}
            style={pillStyle}
          >
            <View className="absolute inset-0 bg-border opacity-80" />
            <Animated.View className="absolute inset-0 bg-primary" style={activeStyle} />
          </Animated.View>
        </View>
      </GestureDetector>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  guide: {
    left: "50%",
    width: HAIRLINE_WIDTH,
    marginLeft: -HAIRLINE_WIDTH / 2,
  },
});
