import type { LegendListRef } from "@legendapp/list/react-native";

export const THREAD_FEED_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: { dataChange: true, itemLayout: true, layout: true },
} as const;

// Re-arm end following only at the end itself: a release short of it, such as pulling to
// load earlier activity, must not snap back to the end.
export const THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD = 0;

// Android clamps a scroll issued before native layout. LegendList can already report the
// requested offset then, so only a native scroll event confirms that the feed got there.
export function createAndroidThreadEndScroll() {
  let offset = 0;
  let pending = false;
  const isShortOfEnd = (list: LegendListRef) => {
    const { contentLength, scrollLength } = list.getState();
    return contentLength - scrollLength > offset + 1;
  };
  const request = (list: LegendListRef | null, animated: boolean) => {
    if (!list) return;
    pending = isShortOfEnd(list);
    if (!pending) return;
    list.cancelScroll();
    list.getNativeScrollRef()?.scrollToEnd({ animated });
  };
  return {
    request,
    onContentSizeChange(list: LegendListRef | null) {
      if (pending) request(list, false);
    },
    onScroll(list: LegendListRef | null, y: number) {
      offset = y;
      // The end can move while the scroll runs, so compare with where it is now.
      if (pending && list) pending = isShortOfEnd(list);
    },
    cancel() {
      pending = false;
      offset = 0;
    },
  };
}
