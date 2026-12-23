import type { ReactNode, Ref } from "react";
import { ScrollView, type ScrollViewInstance } from "react-native";

import { useSheetContentBottomInset } from "./useBarInset";

/** The scrolling body of a form in a Sheet: its ListSections, inset and spaced. */
export function SheetFormScrollView({
  ref,
  children,
}: {
  readonly ref?: Ref<ScrollViewInstance>;
  readonly children: ReactNode;
}) {
  const paddingBottom = useSheetContentBottomInset();
  return (
    <ScrollView
      ref={ref}
      className="flex-1 bg-sheet-solid"
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets
      // Without it, focusing or scrolling to the first section leaves it under the sheet's bar.
      scrollToOverflowEnabled
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom }}
      keyboardShouldPersistTaps="handled"
    >
      {children}
    </ScrollView>
  );
}
