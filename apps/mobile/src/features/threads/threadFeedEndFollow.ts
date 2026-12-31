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
  let target: number | null = null;
  const request = (list: LegendListRef | null, animated: boolean) => {
    if (!list) return;
    const { contentLength, scrollLength } = list.getState();
    const end = contentLength - scrollLength;
    target = end > offset + 1 ? end : null;
    if (target === null) return;
    list.cancelScroll();
    list.getNativeScrollRef()?.scrollToEnd({ animated });
  };
  return {
    request,
    onContentSizeChange(list: LegendListRef | null) {
      if (target !== null) request(list, false);
    },
    onScroll(y: number) {
      offset = y;
      if (target !== null && y + 1 >= target) target = null;
    },
    cancel() {
      target = null;
      offset = 0;
    },
  };
}
