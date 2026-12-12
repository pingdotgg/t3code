import type { ReactNode } from "react";
import { View } from "react-native";
import { FullWindowOverlay } from "react-native-screens";

export function WindowOverlay(props: {
  background: ReactNode;
  children: ReactNode;
  onRequestClose: () => void;
}) {
  return (
    <FullWindowOverlay unstable_accessibilityContainerViewIsModal>
      <View
        className="flex-1"
        accessibilityViewIsModal
        onAccessibilityEscape={props.onRequestClose}
      >
        {props.background}
        {props.children}
      </View>
    </FullWindowOverlay>
  );
}
