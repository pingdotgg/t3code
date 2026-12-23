import { useGT } from "gt-react-native";
import { useId, useState } from "react";
import { Platform, View } from "react-native";
import { FormSheet, ScreenStack, ScreenStackHeaderRightView } from "react-native-screens";
import { useResolveClassNames } from "uniwind";

import { nativeHeaderScrollEdgeEffects } from "../../native/StackHeader";
import { formSheetDetents } from "../../native/sheet-surface";
import { NativeHeader, NativeScreen } from "../../native/ThemedScreenStack";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { SheetOpenContext } from "./SheetOpenContext";
import { useConfirmDiscard } from "./useConfirmDiscard";

const HEADER_SCROLL_EDGE_EFFECTS = nativeHeaderScrollEdgeEffects(Platform.OS, Platform.Version);

const HEADER_PROPS = {
  backgroundColor: "rgba(0,0,0,0)",
  tintColorClassName: "accent-foreground",
  hideShadow: false,
  titleColorClassName: "accent-foreground",
  titleFontSize: 18,
  titleFontWeight: "800",
  translucent: true,
} as const;

export type { SheetProps } from "./Sheet.types";
import type { SheetProps } from "./Sheet.types";
import { useControlTheme } from "./useControlTheme";

/** Native presentation. Scrollable children use automatic insets beneath the iOS header. */
export function Sheet(props: SheetProps) {
  const gt = useGT();
  const containerStyle = useResolveClassNames("bg-sheet");
  const { colors } = useControlTheme();
  const screenId = useId();
  const [kept, setKept] = useState(true);
  const isOpen = kept && props.open !== false;
  const close = () => {
    if (!props.dismissDisabled) setKept(false);
  };
  const confirmDiscard = useConfirmDiscard();

  const { confirm, page } = props;
  const closeItem = {
    type: "button" as const,
    icon: { name: "xmark" as const, type: "sfSymbol" as const },
    accessibilityLabel: confirm ? gt`Cancel` : gt`Close ${{ title: props.title }}`,
    identifier: `app-sheet-close-${screenId}`,
    disabled: props.dismissDisabled,
    onPress: close,
  };

  return (
    <FormSheet
      isOpen={isOpen}
      detents={props.fullHeight ? [1] : formSheetDetents(0.5, 0.9)}
      prefersGrabberVisible
      preventNativeDismiss={props.dismissDisabled || props.unsaved}
      onNativeDismissPrevented={
        props.dismissDisabled ? undefined : () => confirmDiscard(() => setKept(false))
      }
      // The header holds the close button, so the Duo needs no rail inside this sheet.
      prefersHorizontalBars
      nativeContainerStyle={containerStyle}
      onDidAppear={props.onShown}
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
            <SheetOpenContext value={isOpen}>{props.children}</SheetOpenContext>
            <NativeHeader
              {...HEADER_PROPS}
              hideBackButton
              title={props.title}
              headerLeftBarButtonItems={confirm ? [closeItem] : undefined}
              headerRightBarButtonItems={
                !confirm
                  ? [closeItem]
                  : confirm.loading
                    ? undefined
                    : [
                        {
                          type: "button",
                          icon: { name: "checkmark", type: "sfSymbol" },
                          variant: "prominent",
                          tintColor: colors["--color-prominent-action"],
                          accessibilityLabel: confirm.label,
                          identifier: `app-sheet-confirm-${screenId}`,
                          disabled: confirm.disabled,
                          onPress: confirm.onPress,
                        },
                      ]
              }
            >
              {confirm?.loading ? (
                <ScreenStackHeaderRightView>
                  <View
                    className="size-11 items-center justify-center"
                    accessible
                    accessibilityLabel={confirm.label}
                    accessibilityState={{ busy: true }}
                  >
                    <AppActivityIndicator colorClassName="accent-prominent-action" />
                  </View>
                </ScreenStackHeaderRightView>
              ) : null}
            </NativeHeader>
          </NativeScreen>
          {page ? (
            <NativeScreen
              activityState={2}
              enabled
              isNativeStack
              screenId={`app-sheet-page-${screenId}`}
              scrollEdgeEffects={HEADER_SCROLL_EDGE_EFFECTS}
              className="absolute inset-0 bg-sheet"
              onDismissed={page.onBack}
            >
              <SheetOpenContext value={isOpen}>{page.children}</SheetOpenContext>
              <NativeHeader {...HEADER_PROPS} title={page.title} backButtonDisplayMode="minimal" />
            </NativeScreen>
          ) : null}
        </ScreenStack>
      </View>
    </FormSheet>
  );
}
