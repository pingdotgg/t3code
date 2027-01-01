import { readHtmlRenderContentHeight } from "@t3tools/shared/htmlRender";

import { isElementOfAnyWindow } from "../../lib/ownerWindow";
import { isInSideChatPane } from "../../lib/sideChatPane";
import { registerCommands } from "../../shortcuts/dispatcher";
import {
  eventPathContainsSelector,
  TYPE_TO_FOCUS_EDITABLE_SELECTOR,
  TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR,
} from "./composerFocusRedirect";
import { resolveTimelineIsAtEnd } from "./MessagesTimeline.logic";
import {
  createUpwardScrollDetector,
  isHorizontalWheel,
  isTimelineScrollTarget,
} from "./timelineScrollTarget";

/**
 * Which thread the mounted timeline list opened on. LegendList's
 * initialScrollAtEnd only measures for that thread; once the same list shows
 * another thread the opening no longer applies, even if it later returns.
 */
export type TimelineListOpening =
  | { readonly mounted: false }
  | { readonly mounted: true; readonly identity: string | null };

export function nextListOpening(
  current: TimelineListOpening,
  listMounted: boolean,
  identity: string,
): TimelineListOpening {
  if (!listMounted) return current.mounted ? { mounted: false } : current;
  if (!current.mounted) return { mounted: true, identity };
  if (current.identity !== null && current.identity !== identity) {
    return { mounted: true, identity: null };
  }
  return current;
}

export type TimelineScrollDirection = "up" | "down";

/**
 * One user attempt to move the timeline. Gestures come from the viewport's own
 * listeners; "command" is a UI action that is about to move it (minimap,
 * citation, composer page keys, scroll to end).
 */
export type TimelineNavigation =
  | { readonly source: "wheel"; readonly direction: TimelineScrollDirection }
  | { readonly source: "touch" }
  | { readonly source: "pointer"; readonly onScrollbar: boolean }
  | { readonly source: "key"; readonly key: string; readonly direction: TimelineScrollDirection }
  | { readonly source: "scroll" }
  | { readonly source: "command"; readonly releasesFollow: boolean };

export interface TimelineViewport {
  readonly scrollNode: HTMLElement;
  /** Every consumer hears the same navigation, in subscription order. */
  readonly subscribe: (listener: (navigation: TimelineNavigation) => void) => () => void;
  readonly navigate: (options: { readonly releasesFollow: boolean }) => void;
  /**
   * Marks our own scrolling (anchoring a turn, restoring a position) so the
   * upward scroll it causes is not read as the user's. Returns the release.
   */
  readonly holdProgrammaticScroll: () => () => void;
  /** Follow announces letting go, so the list can remember it is reading history. */
  readonly followReleased: () => void;
  readonly onFollowReleased: (listener: () => void) => () => void;
}

const UP_KEYS = new Set(["PageUp", "Home", "ArrowUp"]);
const DOWN_KEYS = new Set(["PageDown", "End", "ArrowDown", " "]);
// Controls where Space / Shift+Space activates the widget instead of scrolling the viewport.
const SPACE_ACTIVATED_SELECTOR = [
  "button",
  "summary",
  "audio[controls]",
  "video[controls]",
  '[role="application"]',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
].join(",");
// Wide enough for an overlay scrollbar, which takes no layout space (macOS Firefox).
const SCROLLBAR_HIT_PX = 16;
// Native scrolling can start several frames after a passive wheel listener runs.
const WHEEL_SCROLL_WINDOW_MS = 150;

/**
 * Owns the timeline scroll node's input listeners for as long as the node is
 * mounted, and turns them into one navigation signal.
 */
export function attachTimelineViewport(
  scrollNode: HTMLElement,
  onFrameResize?: (frame: HTMLIFrameElement) => void,
): TimelineViewport & {
  readonly dispose: () => void;
} {
  // A thread pop-out's timeline is in another window, with its own selection, focus and events.
  const doc = scrollNode.ownerDocument;
  const view = doc.defaultView ?? window;
  const listeners = new Set<(navigation: TimelineNavigation) => void>();
  const followReleasedListeners = new Set<() => void>();
  let programmaticHolds = 0;
  const emit = (navigation: TimelineNavigation) => {
    for (const listener of listeners) listener(navigation);
  };
  // Chromium can keep autoscrolling after middle-button release. A press alone
  // must not unpin a streaming chat, so wait for the timeline itself to move up.
  let middleScrollPending = false;
  const cancelMiddleScroll = () => {
    middleScrollPending = false;
  };
  let lastDiagonalWheel = -Infinity;
  const syncUpwardScrollBaseline = () => {
    scrolledUp({
      top: scrollNode.scrollTop,
      height: scrollNode.scrollHeight,
      programmatic: true,
    });
  };
  const handleWheel = (event: WheelEvent) => {
    cancelMiddleScroll();
    const prevDiagonalWheel = lastDiagonalWheel;
    lastDiagonalWheel = -Infinity;
    if (event.ctrlKey || event.shiftKey) return;
    // A sideways swipe can scroll a table or move the timeline up. Wait for the native scroll.
    if (event.deltaY < 0 && isHorizontalWheel(event.deltaY, event)) {
      lastDiagonalWheel = event.timeStamp;
      if (event.timeStamp - prevDiagonalWheel >= WHEEL_SCROLL_WINDOW_MS) {
        syncUpwardScrollBaseline();
      }
      return;
    }
    if (!isTimelineScrollTarget(event.target, scrollNode, event.deltaY, event)) return;
    emit({ source: "wheel", direction: event.deltaY < 0 ? "up" : "down" });
  };
  const handleTouchMove = () => emit({ source: "touch" });
  // A text selection dragged past the viewport's edge scrolls it with no wheel, key or touch
  // event, so that scroll counts while the mouse button that started the selection is held.
  let mouseHeld = false;
  const releaseMouse = () => {
    mouseHeld = false;
  };
  const selectingText = () => {
    const selection = doc.getSelection();
    return (
      mouseHeld &&
      selection !== null &&
      !selection.isCollapsed &&
      scrollNode.contains(selection.anchorNode)
    );
  };
  // Scrollbar drags produce no wheel/touch events. The scroll node's own padding
  // also targets it, so only a press at its trailing edge counts.
  const handlePointerDown = (event: PointerEvent) => {
    middleScrollPending =
      event.pointerType === "mouse" &&
      event.button === 1 &&
      isElementOfAnyWindow(event.target) &&
      !event.target.closest("a[href]");
    mouseHeld = event.button === 0 && event.pointerType === "mouse";
    if (middleScrollPending || mouseHeld) {
      syncUpwardScrollBaseline();
    }
    emit({
      source: "pointer",
      onScrollbar:
        event.target === scrollNode &&
        scrollNode.getBoundingClientRect().right - event.clientX <=
          Math.max(SCROLLBAR_HIT_PX, scrollNode.offsetWidth - scrollNode.clientWidth),
    });
  };
  // Clicking message text can leave DOM focus on body, and keyboard scrolling
  // bypasses wheel and pointer events, so scroll keys are heard app-wide.
  // Body keys belong to the main timeline; a side chat's hears only its own.
  const handleKeyDown = (event: KeyboardEvent, consumed: boolean) => {
    cancelMiddleScroll();
    const shiftSpace = event.key === " " && event.shiftKey;
    const direction =
      UP_KEYS.has(event.key) || shiftSpace ? "up" : DOWN_KEYS.has(event.key) ? "down" : null;
    if (
      direction === null ||
      consumed ||
      !isElementOfAnyWindow(event.target) ||
      (!scrollNode.contains(event.target) &&
        ((event.target !== doc.body && event.target !== doc.documentElement) ||
          isInSideChatPane(scrollNode))) ||
      event.isComposing ||
      event.altKey ||
      // Browsers scroll to an end for Ctrl+Home and Ctrl+End, as for the bare keys.
      (event.ctrlKey && event.key !== "Home" && event.key !== "End") ||
      event.metaKey ||
      (event.shiftKey && !shiftSpace) ||
      eventPathContainsSelector(event, TYPE_TO_FOCUS_EDITABLE_SELECTOR) ||
      (event.key === " " && eventPathContainsSelector(event, SPACE_ACTIVATED_SELECTOR)) ||
      doc.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) ||
      (scrollNode.contains(event.target) &&
        !isTimelineScrollTarget(event.target, scrollNode, direction === "up" ? -1 : 1))
    ) {
      return;
    }
    emit({ source: "key", key: event.key, direction });
  };
  // Input inside an embedded frame reaches none of the listeners above, but
  // its scroll still chains out to the timeline.
  const scrolledUp = createUpwardScrollDetector({
    top: scrollNode.scrollTop,
    height: scrollNode.scrollHeight,
  });
  // Live HTMLCollection makes checking for embedded iframes O(1) instead of walking the timeline DOM.
  const iframes = scrollNode.getElementsByTagName("iframe");
  const frameHasInput = () => {
    if (iframes.length === 0) return false;
    if (doc.activeElement?.localName === "iframe" && scrollNode.contains(doc.activeElement)) {
      return true;
    }
    for (let index = 0; index < iframes.length; index += 1) {
      if (iframes[index]?.matches(":hover")) return true;
    }
    return false;
  };
  const handleScroll = (event: Event) => {
    const diagonalWheelActive = event.timeStamp - lastDiagonalWheel < WHEEL_SCROLL_WINDOW_MS;
    const top = scrollNode.scrollTop;
    const height = scrollNode.scrollHeight;
    if (
      scrolledUp({
        top,
        height,
        programmatic: programmaticHolds > 0,
      }) &&
      (middleScrollPending || diagonalWheelActive || selectingText() || frameHasInput()) &&
      // LegendList updates its scroll state on the next animation frame.
      resolveTimelineIsAtEnd({
        contentLength: height,
        scroll: top,
        scrollLength: scrollNode.clientHeight,
      }) === false
    ) {
      cancelMiddleScroll();
      emit({ source: "scroll" });
    }
  };
  const frameHeights = new WeakMap<HTMLIFrameElement, number>();
  const handleFrameResize = (event: MessageEvent) => {
    const height = readHtmlRenderContentHeight(event.data);
    if (height === undefined) return;
    const frame = [...scrollNode.querySelectorAll("iframe")].find(
      (frame) => frame.contentWindow === event.source,
    );
    if (!frame) return;
    const previous = frameHeights.get(frame);
    frameHeights.set(frame, height);
    if (previous !== undefined && previous !== height && doc.activeElement === frame) {
      emit({ source: "command", releasesFollow: true });
      onFrameResize?.(frame);
    }
  };
  // Run before frame listeners resize rows, so an accordion cannot drag the reader to the end.
  view.addEventListener("message", handleFrameResize, true);
  scrollNode.addEventListener("scroll", handleScroll, { passive: true });
  scrollNode.addEventListener("wheel", handleWheel, { passive: true });
  scrollNode.addEventListener("touchmove", handleTouchMove, { passive: true });
  scrollNode.addEventListener("pointerdown", handlePointerDown, { passive: true });
  view.addEventListener("pointerup", releaseMouse, true);
  view.addEventListener("pointerdown", cancelMiddleScroll, true);
  view.addEventListener("pointercancel", cancelMiddleScroll, true);
  view.addEventListener("blur", cancelMiddleScroll);
  view.addEventListener("pointercancel", releaseMouse, true);
  const unregisterKeyDown = registerCommands({}, { observe: handleKeyDown, view });
  return {
    scrollNode,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    navigate: ({ releasesFollow }) => emit({ source: "command", releasesFollow }),
    holdProgrammaticScroll: () => {
      programmaticHolds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        programmaticHolds -= 1;
      };
    },
    followReleased: () => {
      for (const listener of followReleasedListeners) listener();
    },
    onFollowReleased: (listener) => {
      followReleasedListeners.add(listener);
      return () => followReleasedListeners.delete(listener);
    },
    dispose: () => {
      view.removeEventListener("message", handleFrameResize, true);
      listeners.clear();
      followReleasedListeners.clear();
      scrollNode.removeEventListener("scroll", handleScroll);
      scrollNode.removeEventListener("wheel", handleWheel);
      scrollNode.removeEventListener("touchmove", handleTouchMove);
      scrollNode.removeEventListener("pointerdown", handlePointerDown);
      view.removeEventListener("pointerup", releaseMouse, true);
      view.removeEventListener("pointerdown", cancelMiddleScroll, true);
      view.removeEventListener("pointercancel", cancelMiddleScroll, true);
      view.removeEventListener("blur", cancelMiddleScroll);
      view.removeEventListener("pointercancel", releaseMouse, true);
      unregisterKeyDown();
    },
  };
}

/**
 * Whether a navigation can carry the viewport away from the live edge. A spurious
 * release while pinned never re-arms, so streaming stops following. Downward input
 * counts only outside the end band: streaming growth makes isAtEnd flicker false
 * for a frame, and a gesture then must not release follow.
 */
export function navigationReleasesFollow(
  navigation: TimelineNavigation,
  viewport: { readonly contentScrollsUp: () => boolean; readonly awayFromEnd: () => boolean },
): boolean {
  switch (navigation.source) {
    case "wheel":
      return navigation.direction === "up" && viewport.contentScrollsUp();
    case "key":
      return navigation.direction === "up" ? viewport.contentScrollsUp() : viewport.awayFromEnd();
    case "pointer":
      return navigation.onScrollbar ? viewport.contentScrollsUp() : viewport.awayFromEnd();
    case "touch":
      // Touch direction is not observable; an upward flick leaves the end
      // band within its first few events.
      return viewport.awayFromEnd();
    case "scroll":
      return true;
    case "command":
      return navigation.releasesFollow;
  }
}

/**
 * Whether the timeline keeps the live end in view. An anchored new turn is
 * following with an anchor present (the anchor lives with the thread's
 * timeline state). `atEnd` only matters once released: while following, the
 * list is at its end by definition.
 */
export type TimelineFollow =
  | { readonly mode: "following" }
  | { readonly mode: "released"; readonly atEnd: boolean };

export type TimelineFollowEvent =
  | { readonly type: "navigated" }
  | { readonly type: "followEnd" }
  | { readonly type: "reachedEnd" }
  | { readonly type: "leftEnd" };

export const FOLLOWING: TimelineFollow = { mode: "following" };

export function initialTimelineFollow(followEnd: boolean): TimelineFollow {
  return followEnd ? FOLLOWING : { mode: "released", atEnd: false };
}

export function transitionTimelineFollow(
  state: TimelineFollow,
  event: TimelineFollowEvent,
): TimelineFollow {
  switch (event.type) {
    case "navigated":
      return state.mode === "released" ? state : { mode: "released", atEnd: true };
    case "followEnd":
      return FOLLOWING;
    case "reachedEnd":
      // Navigating away while still at the end stays released until the list
      // reports leaving and returning, so a scroll key at the end cannot re-arm.
      return state.mode === "released" && !state.atEnd ? FOLLOWING : state;
    case "leftEnd":
      // While following, the list leaves the end band for a frame on every
      // streamed chunk before the follow scroll catches up.
      return state.mode === "released" && state.atEnd ? { mode: "released", atEnd: false } : state;
  }
}
