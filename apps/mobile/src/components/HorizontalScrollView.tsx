import type { ComponentProps } from "react";
import { ScrollView, type GestureResponderEvent } from "react-native";

import { phoneDrawerTouchBlock } from "../features/layout/workspace/phone-drawer-touch-block";

/** A horizontal ScrollView that the phone drawer's swipe-open never steals a drag from. */
export function HorizontalScrollView(props: Omit<ComponentProps<typeof ScrollView>, "horizontal">) {
  const { onTouchStart, onTouchEnd, onTouchCancel, ...rest } = props;
  return (
    <ScrollView
      {...rest}
      horizontal
      onTouchStart={(event: GestureResponderEvent) => {
        phoneDrawerTouchBlock.set(true);
        onTouchStart?.(event);
      }}
      onTouchEnd={(event: GestureResponderEvent) => {
        phoneDrawerTouchBlock.set(false);
        onTouchEnd?.(event);
      }}
      onTouchCancel={(event: GestureResponderEvent) => {
        phoneDrawerTouchBlock.set(false);
        onTouchCancel?.(event);
      }}
    />
  );
}
