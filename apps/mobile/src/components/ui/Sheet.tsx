import { useGT } from "gt-react-native";
import { useId, useState } from "react";
import { Platform, useWindowDimensions, View } from "react-native";
import { FormSheet, ScreenStack } from "react-native-screens";
import { useResolveClassNames } from "uniwind";

import { nativeHeaderScrollEdgeEffects } from "../../native/StackHeader";
import { formSheetDetents } from "../../native/sheet-surface";
import { NativeHeader, NativeScreen } from "../../native/ThemedScreenStack";

const HEADER_SCROLL_EDGE_EFFECTS = nativeHeaderScrollEdgeEffects(Platform.OS, Platform.Version);

export type { SheetProps } from "./Sheet.types";
import type { SheetProps } from "./Sheet.types";

/** Native presentation. Scrollable children use automatic insets beneath the iOS header. */
export function Sheet(props: SheetProps) {
  const gt = useGT();
  const containerStyle = useResolveClassNames("bg-sheet");
  const screenId = useId();
  const [isOpen, setIsOpen] = useState(true);
  const [contentHeight, setContentHeight] = useState(0);
  const windowHeight = useWindowDimensions().height;
  const close = () => {
    if (!props.dismissDisabled) setIsOpen(false);
  };

  if (props.variant === "plain") {
    // iOS sizes a plain sheet from its measured content; fitToContents isn't wired up on iOS.
    const fit = contentHeight === 0 ? 0.5 : Math.min(1, contentHeight / windowHeight);
    return (
      <FormSheet
        isOpen={isOpen}
        detents={[fit]}
        prefersGrabberVisible
        preventNativeDismiss={props.dismissDisabled}
        nativeContainerStyle={containerStyle}
        onDismiss={props.onClose}
        onNativeDismiss={props.onClose}
      >
        <View
          collapsable={false}
          accessibilityLabel={props.title}
          className="bg-sheet"
          onLayout={(event) => setContentHeight(Math.ceil(event.nativeEvent.layout.height))}
        >
          {props.children}
        </View>
      </FormSheet>
    );
  }
  return (
    <FormSheet
      isOpen={isOpen}
      detents={formSheetDetents(0.5, 0.9)}
      prefersGrabberVisible
      preventNativeDismiss={props.dismissDisabled}
      // The header holds the close button, so the Duo needs no rail inside this sheet.
      prefersHorizontalBars
      nativeContainerStyle={containerStyle}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      {/* Flex children are not bounded by the FormSheet host, so pin to its edges. */}
      <View collapsable={false} className="absolute inset-0 bg-sheet">
        <ScreenStack style={{ flex: 1 }}>
          <NativeScreen
            activityState={2}
            enabled
            isNativeStack
            screenId={`app-sheet-${screenId}`}
            scrollEdgeEffects={HEADER_SCROLL_EDGE_EFFECTS}
            className="flex-1 bg-sheet"
          >
            {props.children}
            <NativeHeader
              backgroundColor="rgba(0,0,0,0)"
              tintColorClassName="accent-foreground"
              hideBackButton
              hideShadow={false}
              title={props.title}
              titleColorClassName="accent-foreground"
              titleFontSize={18}
              titleFontWeight="800"
              translucent
              headerRightBarButtonItems={[
                {
                  type: "button",
                  icon: { name: "xmark", type: "sfSymbol" },
                  accessibilityLabel: gt`Close ${{ title: props.title }}`,
                  identifier: `app-sheet-close-${screenId}`,
                  disabled: props.dismissDisabled,
                  onPress: close,
                },
              ]}
            />
          </NativeScreen>
        </ScreenStack>
      </View>
    </FormSheet>
  );
}
