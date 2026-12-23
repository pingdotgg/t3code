/**
 * A page whose images still arrive is shorter than it will be, so its frame only grows until it has
 * loaded. An outside image can keep the load event away for good, so the wait ends after 30 s.
 */
export function htmlRenderLoadHold() {
  let settled = false;
  let held: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const release = () => {
    settled = true;
    held?.();
    held = undefined;
  };
  return {
    /** Applies a reported height now, or later when it would shrink the frame of a loading page. */
    report(frame: HTMLIFrameElement, height: number, apply: () => void) {
      if (settled || height >= frame.clientHeight) {
        held = undefined;
        apply();
        return;
      }
      held = apply;
      timer ??= setTimeout(release, 30_000);
    },
    /** The page's own load report arrives after the frame's load event; a held height is older. */
    onLoad() {
      settled = true;
      cancel();
      if (held !== undefined) timer = setTimeout(release, 100);
    },
    cancel,
  };
}
