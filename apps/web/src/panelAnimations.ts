import type { AnyRouter } from "@tanstack/react-router";
import { useEffect, useState, useSyncExternalStore } from "react";
import { type PanelAnimationDurationMs } from "@t3tools/contracts/settings";

import { useMediaQuery } from "./hooks/useMediaQuery";
import { useClientSettings } from "./hooks/useSettings";

// Navigation suppression lives outside React. Readers take it when they render a transition
// their own state starts, so lifting it after the new route paints re-renders nothing but the
// layout's `data-panel-animations` attribute.
let navigationSuppressed = true;
let releaseFrames: [number, number] = [0, 0];
const suppressionListeners = new Set<() => void>();

function setNavigationSuppressed(next: boolean) {
  window.cancelAnimationFrame(releaseFrames[0]);
  window.cancelAnimationFrame(releaseFrames[1]);
  if (navigationSuppressed === next) return;
  navigationSuppressed = next;
  for (const listener of suppressionListeners) listener();
}

/** Lifts suppression two browser frames from now, once the current route has painted. */
function releaseAfterPaint() {
  window.cancelAnimationFrame(releaseFrames[0]);
  window.cancelAnimationFrame(releaseFrames[1]);
  releaseFrames[0] = window.requestAnimationFrame(() => {
    releaseFrames[1] = window.requestAnimationFrame(() => setNavigationSuppressed(false));
  });
}

/** Suppresses panel animations from a path change until the new route paints. */
export function subscribePanelNavigationSuppression(router: AnyRouter): () => void {
  if (navigationSuppressed) releaseAfterPaint();
  const unsubscribeNavigate = router.subscribe("onBeforeNavigate", (event) => {
    if (event.pathChanged) setNavigationSuppressed(true);
  });
  const unsubscribeResolved = router.subscribe("onResolved", () => {
    if (navigationSuppressed) releaseAfterPaint();
  });
  return () => {
    unsubscribeNavigate();
    unsubscribeResolved();
  };
}

function readNavigationSuppressed() {
  return navigationSuppressed;
}

function subscribeNavigationSuppressed(listener: () => void) {
  suppressionListeners.add(listener);
  return () => suppressionListeners.delete(listener);
}

const subscribeNever = () => () => {};

/** For the element whose attribute gates panel transitions in CSS. */
export function usePanelNavigationSuppressed(): boolean {
  return useSyncExternalStore(subscribeNavigationSuppressed, readNavigationSuppressed);
}

export function usePanelAnimationSettings(): {
  active: boolean;
  durationMs: PanelAnimationDurationMs;
} {
  const durationMs = useClientSettings((settings) => settings.panelAnimationDurationMs);
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const suppressed = useSyncExternalStore(subscribeNever, readNavigationSuppressed);
  return { active: durationMs > 0 && !prefersReducedMotion && !suppressed, durationMs };
}

export function usePanelPresence<T>(
  open: boolean,
  value: T | null,
  animated: boolean,
  scopeKey: string | null,
  durationMs: PanelAnimationDurationMs,
): { present: boolean; value: T | null } {
  const [present, setPresent] = useState(open);
  const [retained, setRetained] = useState<{ scopeKey: string | null; value: T | null } | null>(
    open ? { scopeKey, value } : null,
  );
  if (open && (retained?.scopeKey !== scopeKey || retained.value !== value)) {
    setRetained({ scopeKey, value });
  }

  if (open && !present) setPresent(true);
  if (!open && !animated && present) setPresent(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the closing panel mounted for its CSS exit transition, then unmount it; the timer is cleared on reopen or unmount.
  useEffect(() => {
    if (open || !animated) return;
    const timeout = window.setTimeout(() => setPresent(false), durationMs);
    return () => window.clearTimeout(timeout);
  }, [animated, durationMs, open]);

  const retainedValue = retained?.scopeKey === scopeKey ? retained.value : null;
  const visible = open || (animated && present && retained?.scopeKey === scopeKey);
  return { present: visible, value: open ? value : visible ? retainedValue : null };
}
