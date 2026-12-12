import * as Haptics from "expo-haptics";
import { cloneElement, isValidElement, type ReactElement } from "react";
import type { AccessibilityActionEvent, PressableProps } from "react-native";
import { AndroidAnchoredMenu, hasVisibleMenuActions } from "./AndroidAnchoredMenu.android";
import type { MenuProps } from "./Menu.types";

export function Menu(props: MenuProps) {
  if (props.shouldOpenOnLongPress && isValidElement(props.children)) {
    if (!hasVisibleMenuActions(props.actions)) {
      return props.children;
    }
    const child = props.children as ReactElement<
      Pick<PressableProps, "accessibilityActions" | "onAccessibilityAction" | "onLongPress">
    >;
    const { longPressAccessibilityLabel } = props;
    return (
      <AndroidAnchoredMenu
        actions={props.actions}
        className={props.className}
        title={props.title}
        style={props.style}
        onPressAction={props.onPressAction}
      >
        {(open) =>
          cloneElement(child, {
            onLongPress: () => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              open();
            },
            ...(longPressAccessibilityLabel === undefined
              ? {}
              : {
                  accessibilityActions: [
                    ...(child.props.accessibilityActions ?? []),
                    { name: "openMenu", label: longPressAccessibilityLabel },
                  ],
                  onAccessibilityAction: (event: AccessibilityActionEvent) => {
                    if (event.nativeEvent.actionName === "openMenu") {
                      open();
                    } else {
                      child.props.onAccessibilityAction?.(event);
                    }
                  },
                }),
          })
        }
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
