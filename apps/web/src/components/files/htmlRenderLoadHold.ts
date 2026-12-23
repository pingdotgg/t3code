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
  const settle = () => {
    settled = true;
    cancel();
    held?.();
    held = undefined;
  };
  return {
    /** Applies a reported height now, or later when it would shrink the frame of a loading page. */
    report(shrinks: boolean, apply: () => void) {
      held = settled || !shrinks ? undefined : apply;
      if (held === undefined) apply();
      else timer ??= setTimeout(settle, 30_000);
    },
    settle,
    cancel,
  };
}
