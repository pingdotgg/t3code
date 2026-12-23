import * as Haptics from "expo-haptics";
import { cloneElement, isValidElement, type ReactElement, useRef } from "react";
import type { PressableProps } from "react-native";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import type { MenuProps } from "./Menu.types";

// React Native's default long press.
const LONG_PRESS_MS = 500;

export function Menu(props: MenuProps) {
  const touchStartedAt = useRef(Number.POSITIVE_INFINITY);
  if (props.shouldOpenOnLongPress && isValidElement(props.children)) {
    const child = props.children as ReactElement<
      Pick<PressableProps, "onLongPress" | "onPress" | "onTouchStart">
    >;
    return (
      <AndroidAnchoredMenu
        actions={props.actions}
        className={props.className}
        title={props.title}
        style={props.style}
        onPressAction={props.onPressAction}
      >
        {(open) => {
          const openFromHold = () => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
            open();
          };
          return cloneElement(child, {
            onLongPress: openFromHold,
            onTouchStart: (event) => {
              touchStartedAt.current = event.nativeEvent.timestamp;
              child.props.onTouchStart?.(event);
            },
            onPress: (event) => {
              // The long-press timer runs in JS, so a busy app reads a real hold as a press.
              // Accessibility clicks lack touch identifiers and stay presses.
              const { identifier, timestamp } = event.nativeEvent;
              if (
                typeof identifier === "number" &&
                timestamp - touchStartedAt.current >= LONG_PRESS_MS
              ) {
                openFromHold();
                return;
              }
              child.props.onPress?.(event);
            },
          });
        }}
      </AndroidAnchoredMenu>
    );
  }
  return (
    <AndroidAnchoredMenu
      actions={props.actions}
      accessibilityLabel={props.accessibilityLabel}
      className={props.className}
      title={props.title}
      style={props.style}
      onPressAction={props.onPressAction}
    >
      {props.children}
    </AndroidAnchoredMenu>
  );
}
