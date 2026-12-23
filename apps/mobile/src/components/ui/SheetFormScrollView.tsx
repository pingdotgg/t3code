import { type ReactNode, type Ref, useEffect, useImperativeHandle, useState } from "react";
import {
  Keyboard,
  type NativeScrollEvent,
  Platform,
  ScrollView,
  type ScrollViewInstance,
  View,
} from "react-native";

import { NativeLayoutObserver } from "../../native/NativeLayoutObserver";
import { useSheetContentBottomInset } from "./useBarInset";

/** A sheet's glass bar on iOS until it is measured; Android draws the bar above the content. */
const EXPECTED_BAR_HEIGHT = Platform.OS === "ios" ? 56 : 0;

export interface SheetFormHandle {
  /** Brings what starts at `top` in the content right under the sheet's bar. */
  readonly scrollToSection: (top: number) => void;
}

/**
 * Brings a form back that was left beyond its end on iOS: React Native moves the content for the
 * keyboard, and unfolding with it open can leave the form out of view until it is dragged. A page
 * at rest is at or above 0, under the bar, so one that just opened is never moved.
 */
function sheetScroll() {
  let view: ScrollViewInstance | null = null;
  let barHeight = EXPECTED_BAR_HEIGHT;
  let offset = 0;
  let bottomInset = 0;
  let contentHeight = 0;
  let viewportHeight = 0;
  const returnFromBeyondEnd = () => {
    if (Platform.OS !== "ios" || offset <= 0 || contentHeight === 0 || viewportHeight === 0) return;
    const end = Math.max(-barHeight, contentHeight + bottomInset - viewportHeight);
    if (offset > end + 1) view?.scrollTo({ y: end, animated: false });
  };
  return {
    attach: (next: ScrollViewInstance | null) => {
      view = next;
    },
    scrollToSection: (top: number) => view?.scrollTo({ y: top - barHeight }),
    scrolled: ({ contentOffset, contentInset }: NativeScrollEvent) => {
      offset = contentOffset.y;
      bottomInset = contentInset.bottom;
    },
    contentResized: (height: number) => {
      contentHeight = height;
    },
    viewportResized: (height: number) => {
      viewportHeight = height;
      returnFromBeyondEnd();
    },
    barMeasured: (height: number) => {
      barHeight = height;
    },
    keyboardMoved: returnFromBeyondEnd,
  };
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
  const [scroll] = useState(sheetScroll);
  useImperativeHandle(ref, () => ({ scrollToSection: scroll.scrollToSection }), [scroll]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks the native offset once the keyboard has moved it
  useEffect(() => {
    const moved = Keyboard.addListener("keyboardDidChangeFrame", scroll.keyboardMoved);
    const hidden = Keyboard.addListener("keyboardDidHide", scroll.keyboardMoved);
    return () => {
      moved.remove();
      hidden.remove();
    };
  }, [scroll]);
  return (
    <View className="flex-1">
      <ScrollView
        ref={(next) => scroll.attach(next)}
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        // Without it, focusing or scrolling to the first section leaves it under the sheet's bar.
        scrollToOverflowEnabled
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom }}
        // iOS reports each touch in a sheet twice, from the sheet and from its page. With "handled"
        // the second one lets the scroll view take the tap from a row to close the keyboard.
        keyboardShouldPersistTaps={Platform.OS === "ios" ? "always" : "handled"}
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "none"}
        scrollEventThrottle={16}
        onScroll={({ nativeEvent }) => scroll.scrolled(nativeEvent)}
        onContentSizeChange={(_width, height) => scroll.contentResized(height)}
        onLayout={({ nativeEvent }) => scroll.viewportResized(nativeEvent.layout.height)}
      >
        {children}
      </ScrollView>
      <NativeLayoutObserver onChange={({ safeArea }) => scroll.barMeasured(safeArea.top)} />
    </View>
  );
}
