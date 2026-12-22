import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { AndroidFormSheet } from "./AndroidFormSheet.android";
import { AppBar } from "./AppBar";
import { ScreenContent } from "./ScreenContent";
import { SheetOpenContext } from "./SheetOpenContext";
import type { SheetProps } from "./Sheet.types";
export type { SheetProps } from "./Sheet.types";

export function Sheet(props: SheetProps) {
  const gt = useGT();
  const [isOpen, setIsOpen] = useState(true);
  const { confirm, page } = props;
  const close = props.dismissDisabled ? undefined : () => setIsOpen(false);
  return (
    <AndroidFormSheet
      isOpen={isOpen}
      detents={props.fullHeight ? [0.9] : [0.5, 0.9]}
      // Back and a swipe leave the pushed page first.
      preventNativeDismiss={props.dismissDisabled || page !== undefined}
      onNativeDismissPrevented={page?.onBack}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      {page ? (
        <AppBar sheet title={page.title} onBack={page.onBack} hideBottomBorder />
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
      <ScreenContent avoidsKeyboard={confirm !== undefined}>
        <SheetOpenContext value={isOpen}>
          {/* Stays mounted under a page, so the form keeps its scroll position. */}
          <View collapsable={false} className={page ? "hidden" : "flex-1"}>
            {props.children}
          </View>
          {page?.children}
        </SheetOpenContext>
      </ScreenContent>
    </AndroidFormSheet>
  );
}
