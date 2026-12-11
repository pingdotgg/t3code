import { useStableCallback } from "../../hooks/useStableCallback";
import { useLayoutEffect, useRef } from "react";
import {
  DRAFT_HERO_TRANSITION_ANIMATION_ID,
  DRAFT_HERO_TRANSITION_EASING,
} from "./draftHeroTransition";

function readCurrentRouteLocation(): string | null {
  if (typeof window === "undefined") return null;
  return `${window.location.pathname}${window.location.hash}`;
}

export function useDraftHeroLayoutTransition(
  isDraftHeroState: boolean,
  animationsActive: boolean,
  animationDurationMs: number,
  threadKey?: string | null,
) {
  const transitionGroupRef = useRef<HTMLDivElement | null>(null);
  const composerAnchorRef = useRef<HTMLDivElement | null>(null);
  const previousStateRef = useRef(isDraftHeroState);
  const previousThreadKeyRef = useRef(threadKey);
  const previousLocationRef = useRef<string | null>(readCurrentRouteLocation());
  const capturedForDockRef = useRef(false);
  const previousComposerRectRef = useRef<DOMRect | null>(null);
  const animationRef = useRef<Animation | null>(null);
  const captureComposerRect = useStableCallback(() => {
    previousComposerRectRef.current = composerAnchorRef.current?.getBoundingClientRect() ?? null;
    previousLocationRef.current = readCurrentRouteLocation();
    capturedForDockRef.current = true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the committed composer rect and starts a FLIP Web Animation before paint
  useLayoutEffect(() => {
    const transitionGroup = transitionGroupRef.current;
    const currentLocation = readCurrentRouteLocation();
    // Only animate downward when docking the same draft on send, never upward on Cmd+N or across threads.
    const dockingFromHero = previousStateRef.current && !isDraftHeroState;
    const sameThread =
      threadKey !== undefined
        ? previousThreadKeyRef.current === threadKey
        : capturedForDockRef.current && previousLocationRef.current === currentLocation;
    capturedForDockRef.current = false;

    const shouldMeasure =
      (dockingFromHero && sameThread) || (threadKey !== undefined && isDraftHeroState);
    const nextComposerRect = shouldMeasure
      ? (composerAnchorRef.current?.getBoundingClientRect() ?? null)
      : null;
    const mobileComposerTransitionActive =
      typeof document !== "undefined" &&
      document.documentElement.dataset.mobileComposerRouteTransition === "true";

    animationRef.current?.cancel();
    animationRef.current = null;
    const previousComposerRect = previousComposerRectRef.current;
    if (
      dockingFromHero &&
      sameThread &&
      animationsActive &&
      !mobileComposerTransitionActive &&
      transitionGroup &&
      previousComposerRect &&
      nextComposerRect &&
      typeof transitionGroup.animate === "function"
    ) {
      const translateX = previousComposerRect.left - nextComposerRect.left;
      const translateY = previousComposerRect.top - nextComposerRect.top;
      if (Math.abs(translateX) >= 0.5 || Math.abs(translateY) >= 0.5) {
        const animation = transitionGroup.animate(
          [
            { transform: `translate3d(${translateX}px, ${translateY}px, 0)` },
            { transform: "translate3d(0, 0, 0)" },
          ],
          {
            duration: animationDurationMs,
            easing: DRAFT_HERO_TRANSITION_EASING,
          },
        );
        animation.id = DRAFT_HERO_TRANSITION_ANIMATION_ID;
        animationRef.current = animation;
        void animation.finished
          .catch(() => undefined)
          .then(() => {
            if (animationRef.current === animation) animationRef.current = null;
          });
      }
    }
    previousStateRef.current = isDraftHeroState;
    previousThreadKeyRef.current = threadKey;
    previousLocationRef.current = currentLocation;
    previousComposerRectRef.current = nextComposerRect;
  }, [animationDurationMs, animationsActive, isDraftHeroState, threadKey]);

  return { transitionGroupRef, composerAnchorRef, captureComposerRect } as const;
}
