import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { Platform, Pressable, StyleSheet, View, type AccessibilityActionEvent } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { runOnJS, useSharedValue, type SharedValue } from "react-native-reanimated";
import { cn } from "../../lib/cn";

const ACCESSIBILITY_RESIZE_STEP = 24;

export interface WorkspacePaneDividerPreview {
  readonly active: SharedValue<number>;
  readonly width: SharedValue<number>;
  readonly minWidth: number;
  readonly maxWidth: number;
}

interface WorkspacePaneDividerProps {
  readonly accessibilityLabel: string;
  readonly currentWidth: number;
  readonly resizeDirection: 1 | -1;
  readonly onResizeStart?: () => void;
  readonly onResizeBy?: (delta: number) => void;
  readonly onResizeEnd?: () => void;
  /**
   * When provided, tracks the pan gesture purely on the UI thread via Reanimated shared values
   * and commits the settled width once on gesture end instead of re-rendering per frame.
   */
  readonly preview?: WorkspacePaneDividerPreview;
  readonly onResizeCommit?: (finalWidth: number) => void;
}

export function WorkspacePaneDivider(props: WorkspacePaneDividerProps) {
  const gt = useGT();
  const [dragging, setDragging] = useState(false);
  const currentWidthSV = useSharedValue(props.currentWidth);
  const minWidthSV = useSharedValue(props.preview?.minWidth ?? 0);
  const maxWidthSV = useSharedValue(props.preview?.maxWidth ?? 0);
  const directionSV = useSharedValue(props.resizeDirection);
  const dragStartWidthSV = useSharedValue(props.currentWidth);
  const previewActiveSV = props.preview?.active ?? null;
  const previewWidthSV = props.preview?.width ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs latest bounds into shared values read by the UI-thread pan worklet
  useEffect(() => {
    currentWidthSV.set(props.currentWidth);
    directionSV.set(props.resizeDirection);
    if (props.preview) {
      minWidthSV.set(props.preview.minWidth);
      maxWidthSV.set(props.preview.maxWidth);
    }
  }, [
    currentWidthSV,
    directionSV,
    minWidthSV,
    maxWidthSV,
    props.currentWidth,
    props.resizeDirection,
    props.preview,
  ]);

  const handleResizeStart = useEffectEvent(() => {
    setDragging(true);
    props.onResizeStart?.();
  });
  const handleResize = useEffectEvent((translationX: number) => {
    props.onResizeBy?.(translationX * props.resizeDirection);
  });
  const handleResizeEnd = useEffectEvent(() => {
    setDragging(false);
    props.onResizeEnd?.();
  });
  const handleCommitWidth = useEffectEvent((finalWidth: number) => {
    props.onResizeCommit?.(finalWidth);
  });

  const [resizeGesture] = useState(() =>
    Gesture.Pan()
      .activeOffsetX([-4, 4])
      .failOffsetY([-24, 24])
      .onStart(() => {
        if (previewActiveSV && previewWidthSV) {
          dragStartWidthSV.value = currentWidthSV.value;
          previewWidthSV.value = currentWidthSV.value;
          previewActiveSV.value = 1;
          return;
        }
        runOnJS(handleResizeStart)();
      })
      .onUpdate((event) => {
        if (previewActiveSV && previewWidthSV) {
          const next = dragStartWidthSV.value + event.translationX * directionSV.value;
          previewWidthSV.value = Math.max(minWidthSV.value, Math.min(maxWidthSV.value, next));
          return;
        }
        runOnJS(handleResize)(event.translationX);
      })
      .onFinalize(() => {
        if (previewActiveSV && previewWidthSV) {
          if (previewActiveSV.value === 0) return;
          const finalWidth = previewWidthSV.value;
          const startedWidth = dragStartWidthSV.value;
          previewActiveSV.value = 0;
          if (Math.abs(finalWidth - startedWidth) >= 0.5) {
            runOnJS(handleCommitWidth)(finalWidth);
          }
          return;
        }
        runOnJS(handleResizeEnd)();
      }),
  );

  const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
    const step =
      event.nativeEvent.actionName === "increment"
        ? ACCESSIBILITY_RESIZE_STEP
        : event.nativeEvent.actionName === "decrement"
          ? -ACCESSIBILITY_RESIZE_STEP
          : 0;
    if (step === 0) return;
    if (props.onResizeCommit) {
      const target = props.currentWidth + step;
      const clamped = props.preview
        ? Math.max(props.preview.minWidth, Math.min(props.preview.maxWidth, target))
        : target;
      props.onResizeCommit(clamped);
      return;
    }
    props.onResizeStart?.();
    props.onResizeBy?.(step);
    props.onResizeEnd?.();
  };

  return (
    <GestureDetector gesture={resizeGesture}>
      <Pressable
        className="relative z-[100] -mx-[22px] w-[44px] self-stretch justify-center"
        accessibilityActions={[
          { name: "increment", label: gt("Make pane wider") },
          { name: "decrement", label: gt("Make pane narrower") },
        ]}
        accessibilityLabel={props.accessibilityLabel}
        accessibilityRole="adjustable"
        accessibilityValue={{
          now: Math.round(props.currentWidth),
          text: gt("{width} points wide", { width: Math.round(props.currentWidth) }),
        }}
        onAccessibilityAction={handleAccessibilityAction}
      >
        <View
          className={cn(
            "h-full self-center bg-border opacity-70",
            dragging ? "w-0.5 bg-primary opacity-100" : "w-px",
            Platform.OS === "android" && !dragging && "opacity-0",
          )}
          style={[styles.line, dragging && styles.activeLine]}
        />
      </Pressable>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  line: {
    alignSelf: "center",
    height: "100%",
    width: StyleSheet.hairlineWidth,
  },
  activeLine: {
    width: 2,
  },
});
