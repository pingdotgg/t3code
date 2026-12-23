import { useState, type ComponentProps, type ReactNode } from "react";
import { Platform, Pressable, View, type PointerEvent } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";

import { cn } from "../../lib/cn";
import { useHoverGesture } from "../../lib/useHoverGesture";

// iPhones do not emit pointer hover events; Android Fabric dispatches mouse/stylus pointer
// enter/leave natively on View, so only iPadOS needs RNGH's Gesture.Hover() wrapper.
const USES_IOS_HOVER_GESTURE = Platform.OS === "ios" && Platform.isPad;

type RowPressableProps = Omit<ComponentProps<typeof Pressable>, "children"> & {
  readonly children: ReactNode;
  readonly interactionClassName?: string;
  readonly interactionOpacity?: number;
};

function IosHoverableRowPressable({
  children,
  className,
  interactionClassName = "bg-row-hover",
  interactionOpacity = 1,
  ...props
}: RowPressableProps) {
  const { hovered, hoverGesture } = useHoverGesture(props.disabled ?? false);
  return (
    <GestureDetector gesture={hoverGesture}>
      <Pressable {...props} className={cn("relative overflow-hidden", className)}>
        {hovered && !props.disabled ? (
          <View
            pointerEvents="none"
            className={cn("absolute inset-0", interactionClassName)}
            style={{ opacity: interactionOpacity }}
          />
        ) : null}
        {children}
      </Pressable>
    </GestureDetector>
  );
}

function AndroidHoverableRowPressable({
  children,
  className,
  interactionClassName = "bg-row-hover",
  interactionOpacity = 1,
  onPointerEnter,
  onPointerLeave,
  ...props
}: RowPressableProps) {
  const [hovered, setHovered] = useState(false);
  const handlePointerEnter = (event: PointerEvent) => {
    const pointerType = event.nativeEvent.pointerType;
    if (pointerType === "mouse" || pointerType === "pen") {
      setHovered(true);
    }
    onPointerEnter?.(event);
  };
  const handlePointerLeave = (event: PointerEvent) => {
    if (hovered) setHovered(false);
    onPointerLeave?.(event);
  };
  return (
    <Pressable
      {...props}
      className={cn("relative overflow-hidden", className)}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      {hovered && !props.disabled ? (
        <View
          pointerEvents="none"
          className={cn("absolute inset-0", interactionClassName)}
          style={{ opacity: interactionOpacity }}
        />
      ) : null}
      {children}
    </Pressable>
  );
}

export function RowPressable({
  children,
  className,
  interactionClassName = "bg-row-hover",
  interactionOpacity = 1,
  ...props
}: RowPressableProps) {
  if (Platform.OS === "android") {
    return (
      <AndroidHoverableRowPressable
        {...props}
        className={className}
        interactionClassName={interactionClassName}
        interactionOpacity={interactionOpacity}
      >
        {children}
      </AndroidHoverableRowPressable>
    );
  }
  if (!USES_IOS_HOVER_GESTURE) {
    return (
      <Pressable {...props} className={cn("relative overflow-hidden", className)}>
        {children}
      </Pressable>
    );
  }
  return (
    <IosHoverableRowPressable
      {...props}
      className={className}
      interactionClassName={interactionClassName}
      interactionOpacity={interactionOpacity}
    >
      {children}
    </IosHoverableRowPressable>
  );
}
