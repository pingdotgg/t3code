import { useGT } from "gt-react-native";
import { useId, useState } from "react";
import { Platform, useWindowDimensions, View } from "react-native";
import { FormSheet, ScreenStack } from "react-native-screens";
import { useResolveClassNames } from "uniwind";

import { nativeHeaderScrollEdgeEffects } from "../../native/StackHeader";
import { formSheetDetents } from "../../native/sheet-surface";
import { NativeHeader, NativeScreen } from "../../native/ThemedScreenStack";
import { AppText } from "./AppText";
import { Button } from "./Button";
import { IconButton } from "./IconButton";
import { SheetOpenContext } from "./SheetOpenContext";

const HEADER_SCROLL_EDGE_EFFECTS = nativeHeaderScrollEdgeEffects(Platform.OS, Platform.Version);

export type { SheetProps } from "./Sheet.types";
import type { SheetProps } from "./Sheet.types";

/** Native presentation. Scrollable children use automatic insets beneath the iOS header. */
export function Sheet(props: SheetProps) {
  const gt = useGT();
  const containerStyle = useResolveClassNames("bg-sheet");
  const screenId = useId();
  const { height } = useWindowDimensions();
  const [isOpen, setIsOpen] = useState(true);
  const open = isOpen && props.open !== false;
  const close = () => {
    if (!props.dismissDisabled) setIsOpen(false);
  };
  const closeAccessibilityLabel = props.closeLabel ?? gt`Close ${{ title: props.title }}`;

  if (props.fitToContents) {
    return (
      <FormSheet
        isOpen={open}
        detents="fitToContents"
        prefersGrabberVisible
        preventNativeDismiss={props.dismissDisabled}
        prefersHorizontalBars
        nativeContainerStyle={containerStyle}
        onDidAppear={props.onDidAppear}
        onDismiss={props.onClose}
        onNativeDismiss={props.onClose}
      >
        {/* The sheet sizes to this view, so it has no native header and is not pinned. */}
        <View collapsable={false} className="bg-sheet" style={{ maxHeight: height * 0.9 }}>
          <View className="flex-row items-center px-4 pt-4">
            <View className="w-20" />
            <AppText
              numberOfLines={1}
              className="min-w-0 flex-1 text-center text-lg font-t3-bold text-foreground"
            >
              {props.title}
            </AppText>
            <View className="w-20 items-end">
              {props.closeLabel ? (
                <Button
                  label={props.closeLabel}
                  tone="contrast"
                  size="compact"
                  disabled={props.dismissDisabled}
                  onPress={close}
                />
              ) : (
                <IconButton
                  icon="xmark"
                  accessibilityLabel={closeAccessibilityLabel}
                  disabled={props.dismissDisabled}
                  onPress={close}
                />
              )}
            </View>
          </View>
          <SheetOpenContext value={open}>{props.children}</SheetOpenContext>
        </View>
      </FormSheet>
    );
  }

  return (
    <FormSheet
      isOpen={open}
      detents={formSheetDetents(0.5, 0.9)}
      prefersGrabberVisible
      preventNativeDismiss={props.dismissDisabled}
      // The header holds the close button, so the Duo needs no rail inside this sheet.
      prefersHorizontalBars
      nativeContainerStyle={containerStyle}
      onDidAppear={props.onDidAppear}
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
            <SheetOpenContext value={open}>{props.children}</SheetOpenContext>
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
                  ...(props.closeLabel
                    ? { title: props.closeLabel, variant: "done" as const }
                    : { icon: { name: "xmark", type: "sfSymbol" as const } }),
                  accessibilityLabel: closeAccessibilityLabel,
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
