import type { ComponentProps, ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";

import { cn } from "../../lib/cn";
import { useHoverGesture } from "../../lib/useHoverGesture";

type RowPressableProps = Omit<ComponentProps<typeof Pressable>, "children"> & {
  readonly children: ReactNode;
  readonly interactionClassName?: string;
  readonly interactionOpacity?: number;
};

function HoverRowPressable({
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
        {() => (
          <>
            {hovered && !props.disabled ? (
              <View
                pointerEvents="none"
                className={cn("absolute inset-0", interactionClassName)}
                style={{ opacity: interactionOpacity }}
              />
            ) : null}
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
  interactionClassName,
  interactionOpacity,
  ...props
}: RowPressableProps) {
  if (Platform.OS === "ios" && !Platform.isPad) {
    return (
      <Pressable {...props} className={cn("relative overflow-hidden", className)}>
        {children}
      </Pressable>
    );
  }
  return (
    <HoverRowPressable
      {...props}
      className={className}
      interactionClassName={interactionClassName}
      interactionOpacity={interactionOpacity}
    >
      {children}
    </HoverRowPressable>
  );
}
