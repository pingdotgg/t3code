import { type ComponentProps, createContext, use, useLayoutEffect, useState } from "react";
import { Platform, type ScrollViewInstance, type ViewInstance } from "react-native";
import { cn } from "../../lib/cn";
import { NativeScrollView as ScrollView } from "../../native/NativeScrollViewMarker";
import { useBarOverlap } from "./useBarInset";

export const ScreenScrollViewBottomInset = createContext(0);
/**
 * The screen's surface class. UIKit's scroll-edge material under the header takes the scroll
 * view's own color; a clear scroll view gets the system's near-white bar over the screen's surface.
 */
export const ScreenScrollViewSurface = createContext<string | undefined>(undefined);

/** Scrolls the screen until a view inside it is right under the bar. */
export const ScreenScrollContext = createContext<((view: ViewInstance) => void) | null>(null);

/** Each new object in it scrolls the screen to its top, before anything inside scrolls it. */
export const ScreenScrollResetContext = createContext<object | null>(null);

function screenScroller() {
  let scroll: ScrollViewInstance | null = null;
  let barOverlap = 0;
  return {
    attach: (next: ScrollViewInstance | null, overlap: number) => {
      scroll = next;
      barOverlap = overlap;
    },
    // The content starts under the bar, so its top is above 0.
    scrollToTop: () => scroll?.scrollTo({ y: -barOverlap, animated: false }),
    scrollTo: (view: ViewInstance) => {
      const viewport = scroll;
      const content = viewport?.getInnerViewRef();
      if (!viewport || !content) return;
      view.measureLayout(content, (_x, top) =>
        content.measure((_contentX, _contentY, _contentWidth, contentHeight) =>
          viewport.getNativeScrollRef()?.measure((_viewX, _viewY, _viewWidth, viewHeight) => {
            const end = Math.max(0, contentHeight - viewHeight);
            const y = Math.min(end, Math.max(0, top - 16) - barOverlap);
            viewport.scrollTo({ y, animated: false });
          }),
        ),
      );
    },
  };
}

export function ScreenScrollView(props: ComponentProps<typeof ScrollView>) {
  const bottomInset = use(ScreenScrollViewBottomInset);
  const surface = use(ScreenScrollViewSurface);
  const barOverlap = useBarOverlap();
  const [scroller] = useState(screenScroller);
  const reset = use(ScreenScrollResetContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native view, ahead of the effects of what is inside
  useLayoutEffect(() => {
    if (reset !== null) scroller.scrollToTop();
  }, [reset, scroller]);
  const scrollView = (
    <ScrollView
      // A screen that takes the ref scrolls by itself.
      ref={(next) => scroller.attach(next, barOverlap)}
      // Lets the first section scroll clear of the bar.
      scrollToOverflowEnabled
      {...props}
      // iOS renders the refresh control as the first child; an empty slot keeps the content
      // from remounting (and interrupting native animations) when a screen toggles refresh.
      refreshControl={
        Platform.OS === "ios" ? (props.refreshControl ?? <></>) : props.refreshControl
      }
      className={Platform.OS === "ios" && surface ? cn(surface, props.className) : props.className}
      contentInset={
        Platform.OS === "ios" && bottomInset > 0
          ? { ...props.contentInset, bottom: (props.contentInset?.bottom ?? 0) + bottomInset }
          : props.contentInset
      }
      contentContainerStyle={[
        props.contentContainerStyle,
        Platform.OS === "android" && {
          width: "100%",
          maxWidth: 720,
          alignSelf: "center",
        },
      ]}
    />
  );
  return <ScreenScrollContext value={scroller.scrollTo}>{scrollView}</ScreenScrollContext>;
}
