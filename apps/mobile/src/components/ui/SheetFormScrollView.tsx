import { type ReactNode, type Ref, useImperativeHandle, useRef } from "react";
import { Platform, ScrollView, type ScrollViewInstance, View } from "react-native";

import { NativeLayoutObserver } from "../../native/NativeLayoutObserver";
import { useSheetContentBottomInset } from "./useBarInset";

/** A sheet's glass bar on iOS until it is measured; Android draws the bar above the content. */
const EXPECTED_BAR_HEIGHT = Platform.OS === "ios" ? 56 : 0;

export interface SheetFormHandle {
  /** Brings what starts at `top` in the content right under the sheet's bar. */
  readonly scrollToSection: (top: number) => void;
}

/** The scrolling body of a form in a Sheet: its ListSections, inset and spaced. */
export function SheetFormScrollView({
  ref,
  children,
}: {
  readonly ref?: Ref<SheetFormHandle>;
  readonly children: ReactNode;
}) {
  const paddingBottom = useSheetContentBottomInset();
  const scroll = useRef<ScrollViewInstance | null>(null);
  const barHeight = useRef(EXPECTED_BAR_HEIGHT);
  useImperativeHandle(
    ref,
    () => ({
      // Past the real top the content would stay there, since overflow is on.
      scrollToSection: (top) => scroll.current?.scrollTo({ y: top - barHeight.current }),
    }),
    [],
  );
  return (
    <View className="flex-1">
      <ScrollView
        ref={scroll}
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
      <NativeLayoutObserver
        onChange={({ safeArea }) => {
          barHeight.current = safeArea.top;
        }}
      />
    </View>
  );
}
