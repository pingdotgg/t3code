import { useGT } from "gt-react-native";
import { use, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useHardwareBack } from "../../lib/backHandler";
import { WindowHingeContext } from "../../native/window-hinge-context";
import { WindowOverlay } from "./WindowOverlay";

export function CameraPanel({
  onClose,
  overSheet,
  children,
}: {
  onClose: () => void;
  overSheet: boolean;
  children: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const hinge = use(WindowHingeContext);
  useHardwareBack(true, () => {
    onClose();
    return true;
  });
  return (
    <WindowOverlay>
      <View className="flex-1 justify-end" accessibilityViewIsModal onAccessibilityEscape={onClose}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Cancel`}
          style={StyleSheet.absoluteFill}
          onPress={onClose}
        />
        <View
          className="items-center justify-end overflow-hidden rounded-t-[32px] bg-black"
          style={{
            height: overSheet && Platform.OS === "ios" ? "55%" : "47%",
            marginLeft: hinge ? hinge.x + hinge.width : 0,
            paddingBottom: Math.max(insets.bottom + 8, 32),
          }}
        >
          {children}
        </View>
      </View>
    </WindowOverlay>
  );
}
