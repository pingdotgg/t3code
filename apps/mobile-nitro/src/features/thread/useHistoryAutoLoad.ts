import {
  INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
  transitionThreadHistoryAutoLoad,
} from "@t3tools/client-runtime/state/threads";
import { type RefObject, useRef } from "react";
import { Platform } from "nitro-ui-core";
import type { ScrollEvent } from "nitro-ui-renderer";

import { isListScrolling } from "../../ui/uikit.ts";
import { useScreenSize } from "./embedWidth.ts";

/**
 * Loads older messages before the reader reaches them, by the rule that web and apps/mobile
 * follow. Returns the timeline's scroll handler. A page goes by the key of its first row.
 */
export function useHistoryAutoLoad(props: {
  readonly page: string;
  readonly shownPage: () => string | null;
  /** The page whose oldest rows the reader has come to, null elsewhere. */
  readonly nearOldestRef: RefObject<string | null>;
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly loadEarlier: () => void;
}): ((event: ScrollEvent) => void) | undefined {
  const { page, shownPage, nearOldestRef, hasMoreHistory, loading, failed, loadEarlier } = props;
  const { height } = useScreenSize();
  const state = useRef(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE);
  const lastOffset = useRef(0);
  const requestedPage = useRef<string | null>(null);

  if (!hasMoreHistory) return undefined;
  return (event) => {
    const offset = event.contentOffset.y;
    const up = offset < lastOffset.current;
    lastOffset.current = offset;
    if (requestedPage.current !== page) requestedPage.current = null;
    // Android's list only guesses its offset until its first row is drawn, and is thousands of
    // points off by then. There the rows tell.
    const android = Platform.OS === "android";
    const atTop = up && (android ? nearOldestRef.current === page : offset <= 0);
    const input = {
      viewport: {
        scrollOffset: !android ? offset : atTop ? 0 : Number.MAX_SAFE_INTEGER,
        viewportSize: height,
        // Unknown, as the native list reports only its offset.
        contentSize: 0,
        timestampMs: performance.now(),
        // The list also moves when it opens at a message and when its rows get their size.
        suppressed: !isListScrolling(),
      },
      boundary: {
        hasMoreHistory,
        // Asks once for each page: the request can wait behind another one before it loads, and
        // the page goes into the list once that rests.
        loading: requestedPage.current !== null || loading || shownPage() !== page,
        error: failed ? "failed" : null,
        leadingItemId: page,
        gaps: [],
      },
    };
    let next = transitionThreadHistoryAutoLoad(state.current, {
      type: atTop ? "intent-up" : "scroll",
      ...input,
    });
    // The page went in while the list was at rest, so its rows have their place by now.
    if (next.state.phase === "settling") {
      next = transitionThreadHistoryAutoLoad(next.state, { type: "layout-settled", ...input });
    }
    state.current = next.state;
    if (next.effect === null) return;
    requestedPage.current = page;
    loadEarlier();
  };
}
