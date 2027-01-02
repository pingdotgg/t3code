import { useGT } from "gt-react-native";
import { useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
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
  const gt = useGT();
  const [kept, setKept] = useState(true);
  const isOpen = kept && props.open !== false;
  const { height } = useWindowDimensions();
  // The native sheet ends at the keyboard, so taller content would be cut off instead of scrolling.
  const keyboardHeight = useKeyboardState((state) =>
    props.fitToContents && state.isVisible ? state.height : 0,
  );
  const { confirm, pages = [] } = props;
  const page = pages.at(-1);
  const close = props.dismissDisabled
    ? undefined
    : (props.onCloseRequest ?? (() => setKept(false)));
  const appBar = page ? (
    <AppBar
      sheet
      title={page.title}
      onBack={page.onBack}
      hideBottomBorder
      {...(page.confirm ? { confirm: page.confirm } : {})}
    />
  ) : (
    <AppBar
      sheet
      title={props.title}
      hideBottomBorder
      {...(confirm
        ? { confirm, onClose: close, closeAccessibilityLabel: gt`Cancel` }
        : props.closeLabel
          ? {
              trailing: (
                <Button
                  label={props.closeLabel}
                  tone="text"
                  disabled={props.dismissDisabled}
                  onPress={() => close?.()}
                />
              ),
            }
          : { onBack: close })}
    />
  );
  return (
    <FormSheet
      isOpen={isOpen}
      detents={props.fitToContents ? "fitToContents" : props.fullHeight ? [0.9] : [0.5, 0.9]}
      prefersGrabberVisible={false}
      // Back and a swipe leave the pushed page first.
      preventNativeDismiss={
        props.dismissDisabled || page !== undefined || props.onCloseRequest !== undefined
      }
      onNativeDismissPrevented={
        page ? page.onBack : props.dismissDisabled ? undefined : props.onCloseRequest
      }
      nativeContainerStyle={containerStyle}
      onDidAppear={props.onShown}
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
              style={{ maxHeight: height * 0.92 - keyboardHeight }}
            >
              <ScreenContent fitToContents>
                <SheetOpenContext value={isOpen}>{props.children}</SheetOpenContext>
              </ScreenContent>
              {appBar}
              <SheetGrabber />
            </View>
          ) : (
            // Android FormSheet does not bound flex children.
            <View collapsable={false} className="absolute inset-0 bg-header">
              {appBar}
              <ScreenContent avoidsKeyboard={confirm !== undefined || page?.confirm !== undefined}>
                <SheetOpenContext value={isOpen}>
                  {/* Stays mounted under a page, so the form keeps its scroll position. */}
                  <View collapsable={false} className={page ? "hidden" : "flex-1"}>
                    {props.children}
                  </View>
                  {pages.map((entry) => (
                    <View
                      key={entry.key}
                      collapsable={false}
                      className={entry === page ? "flex-1" : "hidden"}
                    >
                      {entry.children}
                    </View>
                  ))}
                </SheetOpenContext>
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
