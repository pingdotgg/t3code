import { View } from "react-native";
import { FormSheet } from "react-native-screens";
import SheetContentWrapper from "react-native-screens/src/fabric/modals/sheet/SheetContentWrapperNativeComponent";
import { useResolveClassNames } from "uniwind";

import { BottomSheetContext } from "./BottomSheetContext";
import type { PaneSheetProps } from "./PaneSheet.types";
import { RoutedFormSheetContext } from "./RoutedFormSheetContext";

export function AndroidFormSheet({
  children,
  pane,
  ...props
}: PaneSheetProps & { readonly pane?: boolean }) {
  const containerStyle = useResolveClassNames("bg-header");
  const contentStyle = useResolveClassNames(
    pane ? "absolute inset-0 bg-header pt-3" : "absolute inset-0 bg-header",
  );
  return (
    <FormSheet
      {...props}
      preferredCornerRadius={pane ? 28 : undefined}
      nativeContainerStyle={containerStyle}
    >
      <BottomSheetContext value>
        <RoutedFormSheetContext value={false}>
          {/* Material can replace the dialog's centering margin when it applies system insets.
              Reporting the laid-out content size lets Screens remeasure with the current hinge.
              Absolute because Android FormSheet does not bound flex children. */}
          <SheetContentWrapper collapsable={false} style={contentStyle}>
            {children}
            <View
              pointerEvents="none"
              className="absolute top-1 h-1 w-8 self-center rounded-full bg-header-foreground/40"
            />
          </SheetContentWrapper>
        </RoutedFormSheetContext>
      </BottomSheetContext>
    </FormSheet>
  );
}
