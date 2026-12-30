import { type RefObject, useEffect, useState } from "react";

import { observeIntersection } from "~/lib/observeIntersection";

// A page can report no height and never finish loading, for example behind a stalled image.
const REVEAL_TIMEOUT_MS = 5_000;

/**
 * Classes that hide an HTML render's frame until it is ready, so a page never paints clipped at an
 * estimated height first. The delay lets it repaint at its new height before it shows.
 * `isMounted` is for a frame that renders later than its owner.
 */
export function useHtmlRenderReveal(
  frameRef: RefObject<HTMLIFrameElement | null>,
  ready: boolean,
  isMounted = true,
) {
  const [timedOut, setTimedOut] = useState(false);
  const shown = ready || timedOut;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timer that shows a page which never becomes ready
  useEffect(() => {
    const frame = frameRef.current;
    if (shown || !isMounted || frame === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A lazy frame off screen has not started loading, so only time on screen counts.
    const unobserve = observeIntersection(frame, (entry) => {
      clearTimeout(timer);
      if (entry.isIntersecting) timer = setTimeout(() => setTimedOut(true), REVEAL_TIMEOUT_MS);
    });
    return () => {
      unobserve();
      clearTimeout(timer);
    };
  }, [frameRef, shown, isMounted]);
  return shown ? "transition-opacity delay-50 duration-0" : "opacity-0";
}
