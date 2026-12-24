import { type ComponentProps, createContext, use, useState } from "react";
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

function screenScroller() {
  let scroll: ScrollViewInstance | null = null;
  let barOverlap = 0;
  return {
    attach: (next: ScrollViewInstance | null, overlap: number) => {
      scroll = next;
      barOverlap = overlap;
    },
    scrollTo: (view: ViewInstance) => {
      const content = scroll?.getInnerViewRef();
      if (!content) return;
      view.measureLayout(content, (_x, y) => {
        scroll?.scrollTo({ y: Math.max(0, y - barOverlap - 16), animated: false });
      });
    },
  };
}

export function ScreenScrollView(props: ComponentProps<typeof ScrollView>) {
  const bottomInset = use(ScreenScrollViewBottomInset);
  const surface = use(ScreenScrollViewSurface);
  const barOverlap = useBarOverlap();
  const [scroller] = useState(screenScroller);
  const scrollView = (
    <ScrollView
      // A screen that takes the ref scrolls by itself.
      ref={(next) => scroller.attach(next, barOverlap)}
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
