import type { LegendListRef } from "@legendapp/list/react-native";

import type { ThreadEndScroll } from "./threadEndScroll";

// Android clamps a scroll issued before native layout. LegendList can already report the
// requested offset then, so only a native scroll event confirms that the feed got there.
// Never cancel the list's scroll here: that stops end following, which keeps an opening feed
// hidden until it lands and keeps up with output right after.
export function createThreadEndScroll(): ThreadEndScroll {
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
