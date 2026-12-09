import { createContext, useContext, useEffect, useLayoutEffect, useState } from "react";
import { type PanelAnimationDurationMs } from "@t3tools/contracts/settings";

import { useMediaQuery } from "./hooks/useMediaQuery";
import { useClientSettings } from "./hooks/useSettings";

const PanelAnimationSuppressionContext = createContext(false);

export const PanelAnimationSuppressionProvider = PanelAnimationSuppressionContext.Provider;

/**
 * Whether panel animations are held off while `navigationKey`'s route paints. Never while they
 * are off anyway: the flag is a context value, so each flip renders every reader again.
 */
export function usePanelNavigationSuppression(navigationKey: string, animated: boolean): boolean {
  const [paintedNavigationKey, setPaintedNavigationKey] = useState<string | null>(null);
  const suppressed = animated && paintedNavigationKey !== navigationKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Wait two browser frames so the new route paints before panel animations are re-enabled; cancel the frames on change or unmount.
  useEffect(() => {
    if (!suppressed) return;
    let releaseFrame = 0;
    const paintFrame = window.requestAnimationFrame(() => {
      releaseFrame = window.requestAnimationFrame(() => setPaintedNavigationKey(navigationKey));
    });
    return () => {
      window.cancelAnimationFrame(paintFrame);
      window.cancelAnimationFrame(releaseFrame);
    };
  }, [navigationKey, suppressed]);

  return suppressed;
}

export function usePanelAnimationSettings(): {
  active: boolean;
  durationMs: PanelAnimationDurationMs;
} {
  const durationMs = useClientSettings((settings) => settings.panelAnimationDurationMs);
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const suppressed = useContext(PanelAnimationSuppressionContext);
  return { active: durationMs > 0 && !prefersReducedMotion && !suppressed, durationMs };
}

interface PanelPresenceSnapshot<T> {
  readonly scopeKey: string | null;
  readonly value: T | null;
}

const committedOpenPanelPresence = new WeakMap<object, PanelPresenceSnapshot<unknown>>();

function readCommittedOpenPanelPresence<T>(
  slot: object,
  scopeKey: string | null,
  animated: boolean,
  exitCompleteFor: object | null,
): PanelPresenceSnapshot<T> | null {
  if (!animated) return null;
  const existing = committedOpenPanelPresence.get(slot) as PanelPresenceSnapshot<T> | undefined;
  if (existing === undefined || existing.scopeKey !== scopeKey || existing === exitCompleteFor) {
    return null;
  }
  return existing;
}

function writeCommittedOpenPanelPresence<T>(
  slot: object,
  snapshot: PanelPresenceSnapshot<T> | null,
): void {
  if (snapshot === null) {
    committedOpenPanelPresence.delete(slot);
  } else {
    committedOpenPanelPresence.set(slot, snapshot);
  }
}

export function usePanelPresence<T>(
  open: boolean,
  value: T | null,
  animated: boolean,
  scopeKey: string | null,
  durationMs: PanelAnimationDurationMs,
): { present: boolean; value: T | null } {
  const [slot] = useState(() => ({}));
  const [exitCompleteFor, setExitCompleteFor] = useState<object | null>(null);
  const exitingSnapshot = open
    ? null
    : readCommittedOpenPanelPresence<T>(slot, scopeKey, animated, exitCompleteFor);
  const exiting = exitingSnapshot !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Records the last committed open panel snapshot on commit (never during render) and clears it when animation is off or scope changes.
  useLayoutEffect(() => {
    if (open) {
      const existing = committedOpenPanelPresence.get(slot);
      if (existing === undefined || existing.scopeKey !== scopeKey || existing.value !== value) {
        writeCommittedOpenPanelPresence(slot, { scopeKey, value });
      }
      return;
    }
    const existing = committedOpenPanelPresence.get(slot);
    if (existing !== undefined && (!animated || existing.scopeKey !== scopeKey)) {
      writeCommittedOpenPanelPresence(slot, null);
    }
  }, [animated, open, scopeKey, slot, value]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the closing panel mounted for its CSS exit transition, then clear its committed snapshot and unmount; cancelled on reopen or unmount.
  useEffect(() => {
    if (exitingSnapshot === null) return;
    const timeout = window.setTimeout(() => {
      if (committedOpenPanelPresence.get(slot) === exitingSnapshot) {
        writeCommittedOpenPanelPresence(slot, null);
      }
      setExitCompleteFor(exitingSnapshot);
    }, durationMs);
    return () => window.clearTimeout(timeout);
  }, [durationMs, exitingSnapshot, slot]);

  return {
    present: open || exiting,
    value: open ? value : exiting ? exitingSnapshot.value : null,
  };
}
