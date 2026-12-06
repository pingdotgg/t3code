import type { ComponentProps } from "react";
import { ScrollView } from "react-native";
import { GestureDetector, useNativeGesture, type PanGesture } from "react-native-gesture-handler";

import { usePhoneDrawerOpenGesture } from "../features/layout/workspace/phone-workspace-drawer-context";

type HorizontalScrollViewProps = Omit<ComponentProps<typeof ScrollView>, "horizontal">;

function DrawerGuardedHorizontalScrollView(
  props: HorizontalScrollViewProps & { readonly openGesture: PanGesture },
) {
  const { openGesture, ...scrollProps } = props;
  const scrollGesture = useNativeGesture({
    block: openGesture,
    shouldCancelWhenOutside: false,
    delaysChildPressedState: false,
  });
  return (
    <GestureDetector gesture={scrollGesture}>
      <ScrollView {...scrollProps} horizontal />
    </GestureDetector>
  );
}

/** A horizontal ScrollView that blocks the phone drawer's swipe-open natively on the UI thread. */
export function HorizontalScrollView(props: HorizontalScrollViewProps) {
  const openGesture = usePhoneDrawerOpenGesture();
  if (!openGesture) return <ScrollView {...props} horizontal />;
  return <DrawerGuardedHorizontalScrollView {...props} openGesture={openGesture} />;
}
