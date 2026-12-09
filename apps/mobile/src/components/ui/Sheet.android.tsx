import { useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { FormSheet } from "react-native-screens";
import { useResolveClassNames } from "uniwind";
import { AppBar } from "./AppBar";
import { BottomSheetContext } from "./BottomSheetContext";
import { Button } from "./Button";
import { RoutedFormSheetContext } from "./RoutedFormSheetContext";
import { ScreenContent } from "./ScreenContent";
import { SheetOpenContext } from "./SheetOpenContext";
import type { SheetProps } from "./Sheet.types";
export type { SheetProps } from "./Sheet.types";

export function Sheet(props: SheetProps) {
  const containerStyle = useResolveClassNames("bg-header");
  const [isOpen, setIsOpen] = useState(true);
  const open = isOpen && props.open !== false;
  const { height } = useWindowDimensions();
  const appBar = (
    <AppBar
      sheet
      title={props.title}
      onBack={props.dismissDisabled || props.closeLabel ? undefined : () => setIsOpen(false)}
      trailing={
        props.closeLabel ? (
          <Button
            label={props.closeLabel}
            tone="text"
            disabled={props.dismissDisabled}
            onPress={() => setIsOpen(false)}
          />
        ) : undefined
      }
      hideBottomBorder
    />
  );
  return (
    <FormSheet
      isOpen={open}
      detents={props.fitToContents ? "fitToContents" : [0.5, 0.9]}
      prefersGrabberVisible={false}
      preventNativeDismiss={props.dismissDisabled}
      nativeContainerStyle={containerStyle}
      onDidAppear={props.onDidAppear}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      <BottomSheetContext value>
        <RoutedFormSheetContext value={false}>
          {props.fitToContents ? (
            // As in FitSheet: drags follow the first nested-scrolling view, so content renders first.
            <View
              collapsable={false}
              className="flex-col-reverse bg-header"
              style={{ maxHeight: height * 0.92 }}
            >
              <ScreenContent fitToContents>
                <SheetOpenContext value={open}>{props.children}</SheetOpenContext>
              </ScreenContent>
              {appBar}
              <SheetGrabber />
            </View>
          ) : (
            // Android FormSheet does not bound flex children.
            <View collapsable={false} className="absolute inset-0 bg-header">
              {appBar}
              <ScreenContent>
                <SheetOpenContext value={open}>{props.children}</SheetOpenContext>
              </ScreenContent>
              <SheetGrabber />
            </View>
          )}
        </RoutedFormSheetContext>
      </BottomSheetContext>
    </FormSheet>
  );
}

function SheetGrabber() {
  return (
    <View
      pointerEvents="none"
      className="absolute top-1 h-1 w-8 self-center rounded-full bg-header-foreground/40"
    />
  );
}
