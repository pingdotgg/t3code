import { type RefObject, useEffect, useEffectEvent } from "react";

import { observeResize } from "~/lib/observeResize";

const EDIT_HEIGHT_ANIMATION_MS = 180;
const EDIT_HEIGHT_EASING = "cubic-bezier(0.2, 0, 0, 1)";
// A size change follows an edit if it lands this soon after a key, paste or pointer action.
const EDIT_WINDOW_MS = 300;
const MIN_ANIMATED_DELTA_PX = 1;
const EDIT_EVENTS = ["keydown", "beforeinput", "paste", "cut", "pointerdown"] as const;

export const EDIT_HEIGHT_ATTRIBUTE = "data-edit-height";
/** Fired on the container when its height animation ended or was cut short, so observers can publish the end size. */
export const EDIT_HEIGHT_SETTLED_EVENT = "edit-height-settled";

/**
 * True while a descendant of `root` is easing its height. Observers of `root`'s size can skip
 * those in-between sizes: each one would re-render their owner for a frame it paints once.
 */
export function isEditHeightAnimating(root: Element): boolean {
  return root.getAnimations({ subtree: true }).some((animation) => {
    const target = animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
    return target?.hasAttribute(EDIT_HEIGHT_ATTRIBUTE) === true;
  });
}

/**
 * Eases `containerRef`'s height, while `enabled`, when a user action inside the nearest `<form>`
 * (typing, pasting, sending) makes its `contentSelector` match grow or shrink; other size changes
 * snap. `instance` re-attaches the observer when the editor is recreated.
 */
export function useAnimatedEditHeight(options: {
  containerRef: RefObject<HTMLElement | null>;
  contentSelector: string;
  instance: unknown;
  enabled: boolean;
}): void {
  const { containerRef, contentSelector, instance, enabled } = options;
  const isEnabled = useEffectEvent(() => enabled);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observes the editor's layout size and drives a Web Animation on its container; both live outside React and are torn down on cleanup.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof container.animate !== "function") return;
    let settledHeight = container.getBoundingClientRect().height;
    let lastActionAt = Number.NEGATIVE_INFINITY;
    let running: Animation | null = null;
    let stopObserving: (() => void) | null = null;
    // Actions elsewhere on the page are not edits, even if a resize follows them closely.
    const scope = container.closest("form") ?? container;
    const markAction = (event: Event) => {
      if (event.target instanceof Node && scope.contains(event.target)) {
        lastActionAt = performance.now();
      }
    };
    // A pop-out window has its own event stream, so listen on the window that owns the container.
    const view = container.ownerDocument.defaultView ?? window;
    for (const type of EDIT_EVENTS) view.addEventListener(type, markAction, true);

    const announceSettled = () =>
      container.dispatchEvent(new Event(EDIT_HEIGHT_SETTLED_EVENT, { bubbles: true }));

    const onContentResize = () => {
      // A running animation overrides the container's height, so it reports where the motion is.
      const shownHeight = container.getBoundingClientRect().height;
      const from = running === null ? settledHeight : shownHeight;
      const wasAnimating = running !== null;
      running?.cancel();
      running = null;
      const naturalHeight = container.getBoundingClientRect().height;
      settledHeight = naturalHeight;
      if (
        !isEnabled() ||
        performance.now() - lastActionAt > EDIT_WINDOW_MS ||
        Math.abs(from - naturalHeight) < MIN_ANIMATED_DELTA_PX
      ) {
        // The cancelled easing owed observers its end size, and nothing else will report it.
        if (wasAnimating) announceSettled();
        return;
      }
      const animation = container.animate(
        // `clip`, not `hidden`: a hidden box is still scrollable, and moving the caret to a line
        // below the easing edge scrolls it, so the top lines slide away under the clip.
        [
          { height: `${from}px`, overflow: "clip", overflowClipMargin: "2px" },
          { height: `${naturalHeight}px`, overflow: "clip", overflowClipMargin: "2px" },
        ],
        { duration: EDIT_HEIGHT_ANIMATION_MS, easing: EDIT_HEIGHT_EASING },
      );
      running = animation;
      animation.onfinish = () => {
        if (running !== animation) return;
        running = null;
        // The last easing frame can already report the end size, which observers skipped.
        announceSettled();
      };
    };
    const attach = (content: HTMLElement) => {
      settledHeight = container.getBoundingClientRect().height;
      stopObserving = observeResize(content, onContentResize);
    };

    // The editor view mounts after this effect on a first render, so wait for it to appear.
    const present = container.querySelector<HTMLElement>(contentSelector);
    const mountObserver = new MutationObserver(() => {
      const found = container.querySelector<HTMLElement>(contentSelector);
      if (!found) return;
      mountObserver.disconnect();
      attach(found);
    });
    if (present) attach(present);
    else mountObserver.observe(container, { childList: true, subtree: true });

    return () => {
      mountObserver.disconnect();
      stopObserving?.();
      for (const type of EDIT_EVENTS) view.removeEventListener(type, markAction, true);
      if (running !== null) {
        running.cancel();
        running = null;
        announceSettled();
      }
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `instance` only re-attaches the observers when the editor is recreated.
  }, [containerRef, contentSelector, instance]);
}
