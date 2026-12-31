import { createContext, useEffect, useState } from "react";

/**
 * True for a thread kept mounted under Settings or Usage, or shown as a side chat in its
 * parent's panel; its global shortcuts and listeners stand down. A thread pop-out is in the
 * front of its own window, so it is not one: its listeners go on that window.
 */
export const BackgroundThreadContext = createContext(false);

/** True only for a thread kept mounted out of sight under Settings or Usage. */
export const HiddenThreadContext = createContext(false);

/**
 * `inert` under a modal, applied a frame after it paints: Chromium restyles the whole thread
 * when inertness flips, so flipping it with the modal delays Settings on longer threads.
 * The modal holds focus and pointer input for that frame; clearing stays immediate.
 */
export function useDeferredBackgroundInert(background: boolean): boolean {
  const [inert, setInert] = useState(false);
  // Reset in the closing commit, so the next open defers again instead of reusing this one.
  if (!background && inert) setInert(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animation frames after the modal paints, so applying inert does not restyle the thread ahead of it
  useEffect(() => {
    if (!background) return;
    let secondFrameId = 0;
    const firstFrameId = window.requestAnimationFrame(() => {
      secondFrameId = window.requestAnimationFrame(() => setInert(true));
    });
    return () => {
      window.cancelAnimationFrame(firstFrameId);
      window.cancelAnimationFrame(secondFrameId);
    };
  }, [background]);

  return background && inert;
}
