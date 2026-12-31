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
// Never cancel the list's scroll here: that stops end following, which keeps an opening feed
// hidden until it lands and keeps up with output right after.
export function createAndroidThreadEndScroll() {
  let offset = 0;
  let pending = false;
  let listScroll: object | null = null;
  const isShortOfEnd = (list: LegendListRef) => {
    const { contentLength, scrollLength } = list.getState();
    return contentLength - scrollLength > offset + 1;
  };
  const request = (list: LegendListRef | null) => {
    listScroll = null;
    pending = list !== null && isShortOfEnd(list);
    if (pending) list?.getNativeScrollRef()?.scrollToEnd({ animated: false });
  };
  return {
    request,
    /** Call when the list starts its own scroll to the end, and the result once that settles. */
    trackListScroll() {
      const current = (listScroll = {});
      pending = false;
      return (list: LegendListRef | null) => {
        if (listScroll === current) request(list);
      };
    },
    onContentSizeChange(list: LegendListRef | null) {
      if (pending) request(list);
    },
    onScroll(list: LegendListRef | null, y: number) {
      offset = y;
      // The end can move while the scroll runs, so compare with where it is now.
      if (pending && list) pending = isShortOfEnd(list);
    },
    cancel() {
      listScroll = null;
      pending = false;
      offset = 0;
    },
  };
}
