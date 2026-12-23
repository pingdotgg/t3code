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
 * Keeps the form within its scroll range on iOS. With `scrollToOverflowEnabled` nothing else does:
 * React Native moves the content for the keyboard, and a fold changes the sheet's size and bar
 * under it, which can leave the form out of view until it is dragged.
 */
function sheetScroll() {
  let view: ScrollViewInstance | null = null;
  let safeArea = { top: EXPECTED_BAR_HEIGHT, bottom: 0 };
  let offset = -EXPECTED_BAR_HEIGHT;
  let keyboardInset = 0;
  let contentHeight = 0;
  let viewportHeight = 0;
  let atTop = true;
  const settle = () => {
    if (Platform.OS !== "ios" || contentHeight === 0 || viewportHeight === 0) return;
    const start = -safeArea.top;
    const end = Math.max(start, contentHeight + keyboardInset + safeArea.bottom - viewportHeight);
    // With the keyboard open, iOS may be scrolling to the focused field, so it's only kept in range.
    const resting = atTop && keyboardInset === 0 ? start : Math.min(end, Math.max(start, offset));
    if (Math.abs(resting - offset) > 1) view?.scrollTo({ y: resting, animated: false });
  };
  return {
    attach: (next: ScrollViewInstance | null) => {
      view = next;
    },
    scrollToSection: (top: number) => view?.scrollTo({ y: top - safeArea.top }),
    scrolled: ({ contentOffset, contentInset }: NativeScrollEvent) => {
      offset = contentOffset.y;
      keyboardInset = contentInset.bottom;
    },
    /** Only where the user or the form stopped counts as a place to return to. */
    stopped: ({ contentOffset }: NativeScrollEvent) => {
      offset = contentOffset.y;
      atTop = offset <= 1 - safeArea.top;
    },
    contentResized: (height: number) => {
      const shrank = height < contentHeight;
      contentHeight = height;
      if (shrank) settle();
    },
    viewportResized: (height: number) => {
      viewportHeight = height;
      settle();
    },
    safeAreaChanged: (next: { readonly top: number; readonly bottom: number }) => {
      safeArea = { top: next.top, bottom: next.bottom };
      settle();
    },
    keyboardMoved: settle,
    keyboardHidden: () => {
      keyboardInset = 0;
      settle();
    },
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
    const hidden = Keyboard.addListener("keyboardDidHide", scroll.keyboardHidden);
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
        onScrollEndDrag={({ nativeEvent }) => scroll.stopped(nativeEvent)}
        onMomentumScrollEnd={({ nativeEvent }) => scroll.stopped(nativeEvent)}
        onContentSizeChange={(_width, height) => scroll.contentResized(height)}
        onLayout={({ nativeEvent }) => scroll.viewportResized(nativeEvent.layout.height)}
      >
        {children}
      </ScrollView>
      <NativeLayoutObserver onChange={({ safeArea }) => scroll.safeAreaChanged(safeArea)} />
    </View>
  );
}
