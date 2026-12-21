import type { ComponentProps, ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import { useResolveClassNames } from "uniwind";

import { cn } from "../../lib/cn";
import { useHoverGesture } from "../../lib/useHoverGesture";

// iPhones do not emit pointer hover events; skipping Gesture.Hover() avoids mounting a native
// gesture recognizer and overlay View on every touch list row.
const SUPPORTS_POINTER_HOVER = Platform.OS !== "ios" || Platform.isPad;
// Long enough that a fling never flashes the rows it starts on.
const ANDROID_PRESS_DELAY_MS = 50;

function HoverableRowPressable({
  children,
  className,
  interactionClassName = "bg-row-hover",
  interactionOpacity = 1,
  ...props
}: Omit<ComponentProps<typeof Pressable>, "children"> & {
  readonly children: ReactNode;
  readonly interactionClassName?: string;
  readonly interactionOpacity?: number;
}) {
  const { hovered, hoverGesture } = useHoverGesture(props.disabled ?? false);
  const { backgroundColor: rippleColor } = useResolveClassNames("bg-foreground/[0.12]");
  return (
    <GestureDetector gesture={hoverGesture}>
      <Pressable
        android_ripple={{ color: rippleColor }}
        unstable_pressDelay={Platform.OS === "android" ? ANDROID_PRESS_DELAY_MS : undefined}
        {...props}
        className={cn("relative overflow-hidden", className)}
      >
        {() => (
          <>
            <View
              pointerEvents="none"
              className={cn("absolute inset-0", interactionClassName)}
              style={{ opacity: props.disabled || !hovered ? 0 : interactionOpacity }}
            />
            {children}
          </>
        )}
      </Pressable>
    </GestureDetector>
  );
}

export function RowPressable({
  children,
  className,
  interactionClassName = "bg-row-hover",
  interactionOpacity = 1,
  ...props
}: Omit<ComponentProps<typeof Pressable>, "children"> & {
  readonly children: ReactNode;
  readonly interactionClassName?: string;
  readonly interactionOpacity?: number;
}) {
  if (!SUPPORTS_POINTER_HOVER) {
    return (
      <Pressable {...props} className={cn("relative overflow-hidden", className)}>
        {children}
      </Pressable>
    );
  }
  return (
    <HoverableRowPressable
      {...props}
      className={className}
      interactionClassName={interactionClassName}
      interactionOpacity={interactionOpacity}
    >
      {children}
    </HoverableRowPressable>
  );
}
