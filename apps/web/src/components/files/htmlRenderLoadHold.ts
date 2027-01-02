import { clampHtmlRenderFitHeight } from "@t3tools/shared/htmlRender";

/**
 * A page whose images still arrive is shorter than it will be, so its frame only grows until it has
 * loaded. An outside image can keep the load event away for good, so the wait ends after 30 s.
 * It comes before the height follower, which may pause: a height from before the pause is too small.
 * `show` runs once the frame has the page's height, or while a slow page is still loading.
 */
export function htmlRenderLoadHold(show: () => void) {
  let settled = false;
  let held: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    clearTimeout(showTimer);
    timer = undefined;
    showTimer = undefined;
  };
  const release = () => {
    settled = true;
    held?.();
    held = undefined;
    show();
  };
  return {
    /** Applies a reported height now, or later when it would shrink the frame of a loading page. */
    report(frame: HTMLIFrameElement, height: number, apply: () => void) {
      if (settled || clampHtmlRenderFitHeight(height) >= frame.clientHeight) {
        held = undefined;
        apply();
        show();
        return;
      }
      held = apply;
      timer ??= setTimeout(release, 30_000);
      // A page that loads faster than this shows once, at its own height.
      showTimer ??= setTimeout(show, 500);
    },
    /** The page's own load report arrives after the frame's load event; a held height is older. */
    onLoad() {
      settled = true;
      cancel();
      if (held === undefined) show();
      else timer = setTimeout(release, 100);
    },
    cancel,
  };
}
