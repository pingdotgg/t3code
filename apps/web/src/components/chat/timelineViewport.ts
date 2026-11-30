import { readHtmlRenderContentHeight } from "@t3tools/shared/htmlRender";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { resolveShortcutCommand, type ShortcutMatchContext } from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { isPreviewFocused } from "../../lib/previewFocus";
import { isInSideChatPane } from "../../lib/sideChatPane";
import { isTerminalFocused } from "../../lib/terminalFocus";
import { isMacPlatform } from "../../lib/utils";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { registerCommands } from "../../shortcuts/dispatcher";
import { primaryServerKeybindingsAtom } from "../../state/server";
import {
  eventPathContainsSelector,
  TYPE_TO_FOCUS_EDITABLE_SELECTOR,
  TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR,
} from "./composerFocusRedirect";
import { resolveTimelineIsAtEnd } from "./MessagesTimeline.logic";
import { classifyTimelineJumpKeyDown } from "./timelineHistoryJump.logic";
import { createUpwardScrollDetector, isTimelineScrollTarget } from "./timelineScrollTarget";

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
// Wide enough for an overlay scrollbar, which takes no layout space (macOS Firefox).
const SCROLLBAR_HIT_PX = 16;

function hasExternalFloatingLayer(scrollNode: HTMLElement): boolean {
  for (const layer of document.querySelectorAll(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)) {
    if (!layer.contains(scrollNode)) return true;
  }
  return false;
}

function defaultJumpShortcutContext(target: EventTarget | null): Partial<ShortcutMatchContext> {
  return {
    terminalFocus: isTerminalFocused(),
    previewFocus: isPreviewFocused(),
    editableFocus: isEditableFocused(target),
    modelPickerOpen: isModelPickerOpen(),
  };
}

export interface TimelineViewportJumpOptions {
  readonly onCommandJump?: (direction: TimelineScrollDirection) => void;
  readonly getShortcutContext?: (
    target: EventTarget | null,
  ) => Partial<ShortcutMatchContext> | undefined;
  readonly isFullscreenAppOpen?: () => boolean;
}

/**
 * Owns the timeline scroll node's input listeners for as long as the node is
 * mounted, and turns them into one navigation signal.
 */
export function attachTimelineViewport(
  scrollNode: HTMLElement,
  onFrameResize?: (frame: HTMLIFrameElement) => void,
  jumpOptions?: TimelineViewportJumpOptions,
): TimelineViewport & {
  readonly dispose: () => void;
} {
  const listeners = new Set<(navigation: TimelineNavigation) => void>();
  const followReleasedListeners = new Set<() => void>();
  let programmaticHolds = 0;
  const emit = (navigation: TimelineNavigation) => {
    for (const listener of listeners) listener(navigation);
  };
  const handleWheel = (event: WheelEvent) => {
    if (event.ctrlKey || !isTimelineScrollTarget(event.target, scrollNode, event.deltaY, event))
      return;
    emit({ source: "wheel", direction: event.deltaY < 0 ? "up" : "down" });
  };
  const handleTouchMove = () => emit({ source: "touch" });
  // Scrollbar drags produce no wheel/touch events. The scroll node's own padding
  // also targets it, so only a press at its trailing edge counts.
  const handlePointerDown = (event: PointerEvent) =>
    emit({
      source: "pointer",
      onScrollbar:
        event.target === scrollNode &&
        scrollNode.getBoundingClientRect().right - event.clientX <=
          Math.max(SCROLLBAR_HIT_PX, scrollNode.offsetWidth - scrollNode.clientWidth),
    });
  // Clicking message text can leave DOM focus on body, and keyboard scrolling
  // bypasses wheel and pointer events, so scroll keys are heard app-wide.
  // Body keys belong to the main timeline; a side chat's hears only its own.
  const handleKeyDown = (event: KeyboardEvent, consumed: boolean) => {
    const targetInScrollNode = event.target instanceof Node && scrollNode.contains(event.target);
    const targetIsDocumentBody =
      event.target === document.body || event.target === document.documentElement;
    const inSideChatPane = isInSideChatPane(scrollNode);

    if (
      jumpOptions?.onCommandJump &&
      event.metaKey &&
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      !event.isComposing &&
      event.keyCode !== 229 &&
      !consumed &&
      !event.defaultPrevented &&
      (targetInScrollNode || (targetIsDocumentBody && !inSideChatPane)) &&
      isMacPlatform(navigator.platform)
    ) {
      const editableFocused =
        isEditableFocused(event.target) ||
        isEditableFocused(document.activeElement) ||
        eventPathContainsSelector(event, TYPE_TO_FOCUS_EDITABLE_SELECTOR);
      const terminalFocused = isTerminalFocused();
      const previewFocused = isPreviewFocused();
      const commandPaletteOpen = isCommandPaletteOpen();
      const modelPickerOpen = isModelPickerOpen();
      if (
        !editableFocused &&
        !terminalFocused &&
        !previewFocused &&
        !commandPaletteOpen &&
        !modelPickerOpen &&
        !jumpOptions.isFullscreenAppOpen?.()
      ) {
        const shortcutContext =
          jumpOptions.getShortcutContext?.(event.target) ??
          defaultJumpShortcutContext(event.target);
        const action = classifyTimelineJumpKeyDown({
          platform: navigator.platform,
          key: event.key,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          isComposing: event.isComposing,
          keyCode: event.keyCode,
          repeat: event.repeat,
          consumed,
          defaultPrevented: event.defaultPrevented,
          targetInScrollNode,
          targetIsDocumentBody,
          inSideChatPane,
          scrollNodeBlockedByAncestor:
            scrollNode.closest(
              '[inert], [hidden], [data-closed], [data-workspace-unavailable="true"], [data-chat-column-maximized-away="true"]',
            ) !== null,
          blockedByFloatingLayer: hasExternalFloatingLayer(scrollNode),
          editableFocused,
          terminalFocused,
          previewFocused,
          commandPaletteOpen,
          modelPickerOpen,
          fullscreenAppOpen: document.querySelector("[data-mcp-app-fullscreen]") !== null,
          innerScrollerConsumes:
            targetInScrollNode &&
            !isTimelineScrollTarget(event.target, scrollNode, event.key === "ArrowUp" ? -1 : 1),
          customShortcutMatched:
            resolveShortcutCommand(event, appAtomRegistry.get(primaryServerKeybindingsAtom), {
              platform: navigator.platform,
              context: shortcutContext,
            }) !== null,
        });
        if (action === "prevent-only") {
          event.preventDefault();
          return;
        }
        if (action === "up" || action === "down") {
          event.preventDefault();
          jumpOptions.onCommandJump(action);
          return;
        }
      }
    }

    const direction = UP_KEYS.has(event.key) ? "up" : DOWN_KEYS.has(event.key) ? "down" : null;
    if (
      direction === null ||
      consumed ||
      !(event.target instanceof Node) ||
      (!targetInScrollNode && (!targetIsDocumentBody || inSideChatPane)) ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      eventPathContainsSelector(event, TYPE_TO_FOCUS_EDITABLE_SELECTOR) ||
      document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) ||
      (targetInScrollNode &&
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
  // Only a frame's input reaches the timeline unseen. Any other unexplained upward move is not
  // the reader's: the browser clamps scrollTop when content briefly shrinks.
  const frameHasInput = () =>
    scrollNode.querySelector("iframe:hover") !== null ||
    (document.activeElement instanceof HTMLIFrameElement &&
      scrollNode.contains(document.activeElement));
  const handleScroll = () => {
    if (
      scrolledUp({
        top: scrollNode.scrollTop,
        height: scrollNode.scrollHeight,
        programmatic: programmaticHolds > 0,
      }) &&
      frameHasInput() &&
      // LegendList updates its scroll state on the next animation frame.
      resolveTimelineIsAtEnd({
        contentLength: scrollNode.scrollHeight,
        scroll: scrollNode.scrollTop,
        scrollLength: scrollNode.clientHeight,
      }) === false
    ) {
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
    if (previous !== undefined && previous !== height && document.activeElement === frame) {
      emit({ source: "command", releasesFollow: true });
      onFrameResize?.(frame);
    }
  };
  // Run before frame listeners resize rows, so an accordion cannot drag the reader to the end.
  window.addEventListener("message", handleFrameResize, true);
  scrollNode.addEventListener("scroll", handleScroll, { passive: true });
  scrollNode.addEventListener("wheel", handleWheel, { passive: true });
  scrollNode.addEventListener("touchmove", handleTouchMove, { passive: true });
  scrollNode.addEventListener("pointerdown", handlePointerDown, { passive: true });
  const unregisterKeyDown = registerCommands({}, { observe: handleKeyDown });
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
      window.removeEventListener("message", handleFrameResize, true);
      listeners.clear();
      followReleasedListeners.clear();
      scrollNode.removeEventListener("scroll", handleScroll);
      scrollNode.removeEventListener("wheel", handleWheel);
      scrollNode.removeEventListener("touchmove", handleTouchMove);
      scrollNode.removeEventListener("pointerdown", handlePointerDown);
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
