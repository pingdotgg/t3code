// Halo's Usage limits sheet: one detent sized to its cards that one downward swipe dismisses, opened
// from a header ring whose tap must not scroll the chat behind it, and which freezes the chat first.
import { useState, useSyncExternalStore } from "react";
import { Platform, useWindowDimensions } from "react-native";

import { sheetRoute } from "../layout/route-options";

export const HALO_USAGE_LIMITS_SHEET_ROUTE = sheetRoute({ detent: "full" });

// The native sheet bar: grabber plus the title row with its glass close button.
const SHEET_BAR_HEIGHT = 74;

/**
 * iOS sizes a detent against the window below the status bar. The sheet takes exactly its content
 * and leaves no space under the last card; content taller than the window keeps the full detent.
 */
export function usageLimitsSheetDetents(input: {
  readonly contentHeight: number | null;
  readonly windowHeight: number;
  readonly topInset: number;
  readonly bottomInset: number;
}): number[] {
  const maxHeight = input.windowHeight - input.topInset;
  if (input.contentHeight === null || maxHeight <= 0) return [1];
  const fit = (SHEET_BAR_HEIGHT + input.contentHeight + input.bottomInset) / maxHeight;
  return fit >= 1 ? [1] : [Math.max(fit, 0.2)];
}

/** The content reports its height; until then the route's full detent holds. */
export function useUsageLimitsSheetFit(insets: { readonly top: number; readonly bottom: number }) {
  const { height: windowHeight } = useWindowDimensions();
  const [contentHeight, setContentHeight] = useState<number | null>(null);
  return {
    options:
      Platform.OS === "ios"
        ? {
            sheetAllowedDetents: usageLimitsSheetDetents({
              contentHeight,
              windowHeight,
              topInset: insets.top,
              bottomInset: insets.bottom,
            }),
          }
        : undefined,
    onContentSizeChange: (_width: number, height: number) => setContentHeight(height),
  };
}

const ROUTE_NAME = "ThreadUsageLimits";
const openingListeners = new Set<() => void>();

export function subscribeUsageLimitsSheetOpening(listener: () => void): () => void {
  openingListeners.add(listener);
  return () => {
    openingListeners.delete(listener);
  };
}

interface UsageLimitsNavigation {
  readonly getState?: () =>
    | {
        readonly index?: number;
        readonly routes?: ReadonlyArray<{ readonly name?: string }>;
      }
    | undefined;
  readonly navigate: (name: typeof ROUTE_NAME) => void;
}

/** Listeners run before navigating so the chat freezes before UIKit hides the keyboard. */
export function openUsageLimitsQuickSheet(navigation: UsageLimitsNavigation): void {
  const state = navigation.getState?.();
  const routes = state?.routes ?? [];
  const top = routes[state?.index ?? routes.length - 1];
  if (top?.name === ROUTE_NAME) return;
  for (const listener of openingListeners) listener();
  navigation.navigate(ROUTE_NAME);
}

// iOS scrolls the screen's scroll view to the top on a tap in the navigation bar. A native bar
// button claims its tap, but the ring is a React view in a custom bar item, so its tap scrolled
// the chat. The chat opts out from the ring's touch down until the bar has handled the release.
const RING_TAP_SETTLE_MS = 1000;
let ringTouched = false;
let ringReleaseTimer: ReturnType<typeof setTimeout> | undefined;
const ringTouchListeners = new Set<() => void>();

function setRingTouched(next: boolean) {
  clearTimeout(ringReleaseTimer);
  if (ringTouched === next) return;
  ringTouched = next;
  for (const listener of ringTouchListeners) listener();
}

function subscribeRingTouch(listener: () => void) {
  ringTouchListeners.add(listener);
  return () => {
    ringTouchListeners.delete(listener);
  };
}

export const usageRingTouchHandlers = {
  onPressIn: () => setRingTouched(true),
  onPressOut: () => {
    clearTimeout(ringReleaseTimer);
    ringReleaseTimer = setTimeout(() => setRingTouched(false), RING_TAP_SETTLE_MS);
  },
};

/** Whether the chat may scroll to top: off while a ring tap could still reach the bar. */
export function useFeedScrollsToTop(): boolean {
  return !useSyncExternalStore(subscribeRingTouch, () => ringTouched);
}

/** No bounce on iOS so a downward drag on content that fits goes straight to the sheet dismiss. */
export function usageLimitsSheetScrollProps(platformOS: string) {
  return platformOS === "ios"
    ? { alwaysBounceVertical: false, nestedScrollEnabled: false }
    : { nestedScrollEnabled: platformOS === "android" };
}
