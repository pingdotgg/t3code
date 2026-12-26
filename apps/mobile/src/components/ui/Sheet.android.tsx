import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { FormSheet } from "react-native-screens";
import { useResolveClassNames } from "uniwind";
import { AppBar } from "./AppBar";
import { BottomSheetContext } from "./BottomSheetContext";
import { RoutedFormSheetContext } from "./RoutedFormSheetContext";
import { ScreenContent } from "./ScreenContent";
import { SheetOpenContext } from "./SheetOpenContext";
import { useConfirmDiscard } from "./useConfirmDiscard";
import type { SheetProps } from "./Sheet.types";
export type { SheetProps } from "./Sheet.types";

export function Sheet(props: SheetProps) {
  const containerStyle = useResolveClassNames("bg-header");
  const gt = useGT();
  const [kept, setKept] = useState(true);
  const isOpen = kept && props.open !== false;
  const { confirm, pages = [] } = props;
  const page = pages.at(-1);
  const close = props.dismissDisabled
    ? undefined
    : (props.onCloseRequest ?? (() => setKept(false)));
  const confirmDiscard = useConfirmDiscard();
  // One question at most: an owner that takes over closing asks for itself.
  const askFirst =
    props.onCloseRequest ??
    (props.unsaved ? () => confirmDiscard(() => setKept(false)) : undefined);
  return (
    <FormSheet
      isOpen={isOpen}
      detents={props.fullHeight ? [0.9] : [0.5, 0.9]}
      prefersGrabberVisible={false}
      // Back and a swipe leave the pushed page first.
      preventNativeDismiss={props.dismissDisabled || page !== undefined || askFirst !== undefined}
      onNativeDismissPrevented={page ? page.onBack : props.dismissDisabled ? undefined : askFirst}
      nativeContainerStyle={containerStyle}
      onDidAppear={props.onShown}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      <BottomSheetContext value>
        <RoutedFormSheetContext value={false}>
          {/* Android FormSheet does not bound flex children. */}
          <View collapsable={false} className="absolute inset-0 bg-header">
            {page ? (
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
                  : { onBack: close })}
              />
            )}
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
            <View
              pointerEvents="none"
              className="absolute top-1 h-1 w-8 self-center rounded-full bg-header-foreground/40"
            />
          </View>
        </RoutedFormSheetContext>
      </BottomSheetContext>
    </FormSheet>
  );
}
